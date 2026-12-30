# The `schwartz-worker` command (docs/SPEC.md §5.8). install.sh writes the settings above this line.
#
# It runs on the host and starts the worker's program, on Linux in a container. It also updates the
# worker, because the program cannot: its container has no access to the host, and what decides about
# updates is kept in $data/update, out of its reach. Nothing that the program says is believed there
# but for one thing: `offer` and `bundle`, which run in a container that can write nothing, check the
# node's update against the pinned release key.
set -eu
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_EXTERNAL_DIFF GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS

settings="${data:?}/update"
versions="${data:?}/versions"
trial_name=schwartz-worker-trial

say() { echo "$1" >&2; }
fail() {
  say "$1"
  exit 1
}
short() { printf %.12s "$1"; }
# Where a setting is kept. What was accepted, approved or tried belongs to the pinned key, so pinning
# another one leaves all of it behind in one step.
where() {
  case $1 in
    newest | failed | held | approved | shown) echo "$settings/$key/$1" ;;
    *) echo "$settings/$1" ;;
  esac
}
get() { cat "$(where "$1")" 2> /dev/null || true; }
# All or nothing: a full disk must not leave an empty pin or an empty time.
put() {
  place=$(where "$1")
  mkdir -p "${place%/*}" && printf '%s\n' "$2" > "$place.tmp" && mv "$place.tmp" "$place"
}
drop() {
  place=$(where "$1")
  rm -f "${place:?}"
}

# The mark first: whatever is changed after it was read ends the worker that starts now.
RESTART_SEEN=$(get restart)
# Read once, so that what begins under one key or mode does not end under another (SPEC §4.16).
key=$(get key)
mode=$(get mode)

# call <exec or nothing> <rw or ro: the worker's data> <arguments of the program>...
# shellcheck disable=SC2086 # some are lists, or nothing
call() {
  how=$1
  access=$2
  shift 2
  RELEASE_KEY=$key
  UPDATE_MODE=$mode
  UPDATE_NEWEST=$(get newest)
  UPDATE_FAILED=$(get failed)
  UPDATE_HELD=$(get held)
  # Another version may have what this one lacked.
  case $UPDATE_HELD in *" $commit") UPDATE_HELD=${UPDATE_HELD%% *} ;; *) UPDATE_HELD='' ;; esac
  WORKER_COMMIT=$commit
  export RELEASE_KEY UPDATE_MODE UPDATE_NEWEST UPDATE_FAILED UPDATE_HELD WORKER_COMMIT
  if [ -z "$engine" ]; then
    $how "$node" "$root/apps/worker/src/main.ts" "$@"
    return
  fi
  # No terminal is attached, so that JSON on stdout and messages on stderr stay apart. The worker
  # writes only to its volume.
  extra=$gpus
  [ "$access" = rw ] || extra=''
  # As Podman has it by default. Without cgroups v2 its users could not start with a limit of ours.
  # No memory limit: it would stop large models (SPEC §5.6).
  [ "$engine" = podman ] || extra="$extra --pids-limit 2048"
  [ "$*" != 'run --trial' ] || extra="$extra --name $trial_name"
  $how "$engine" run --rm --init --interactive $extra \
    --env ALLOW_HTTP --env POLL_SECONDS --env UPDATE_SECONDS --env RESTART_SEEN \
    --env RELEASE_KEY --env UPDATE_MODE --env UPDATE_NEWEST --env UPDATE_FAILED --env UPDATE_HELD \
    --env WORKER_COMMIT \
    --volume "schwartz-worker:/data:$access" --read-only --tmpfs /tmp \
    --cap-drop ALL --security-opt no-new-privileges --log-driver none \
    "$image" "$@"
}

# The commands that take a file, on Linux: that file is mounted under /host, read-only. The container
# sees nothing else of the host.
with_file() { # <file> <command>...
  file=$1
  shift
  [ -e "$file" ] || fail "There is no $file here."
  dir=$(CDPATH='' cd -- "$(dirname -- "$file")" && pwd)
  name=$(basename -- "$file")
  case $dir$name in
    *[,\"]*) fail "Rename the file first: its path has a comma or a quote." ;;
  esac
  command=$*
  # A split model is named by its first file; the others go with it.
  part=${name%-00001-of-[0-9][0-9][0-9][0-9][0-9].gguf}
  set --
  if [ "$part" = "$name" ]; then
    set -- --mount "type=bind,src=$dir/$name,dst=/host/$name,readonly"
  else
    for each in "$dir/$part"-[0-9][0-9][0-9][0-9][0-9]"${name#"$part"-00001}"; do
      set -- "$@" --mount "type=bind,src=$each,dst=/host/${each##*/},readonly"
    done
  fi
  # label=disable: without it, SELinux hides the mounted file from the container.
  # shellcheck disable=SC2086 # the command is one or two plain words
  exec "$engine" run --rm --init "$@" \
    --volume schwartz-worker:/data --read-only --tmpfs /tmp --network none \
    --cap-drop ALL --security-opt no-new-privileges --security-opt label=disable --log-driver none \
    "$image" $command "/host/$name"
}

# --- Updates ---

# Git, with no hooks and none of the user's own settings, which could name programs to run.
git_() {
  HOME="$settings" XDG_CONFIG_HOME="$settings" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false \
    -c protocol.allow=never -c protocol.file.allow=always "$@"
}

describe() { # <state> <id> <signed at> <commit> <bundle> <size>
  state=$1 id=${2:-} at=${3:-} next_commit=${4:-} bundle=${5:-} size=${6:-}
  next="$versions/${id:-none}"
}

# Remembers the update's time, unless a later one is known already.
accept() {
  known=$(get newest)
  [ "$(printf '%s\n' "$at" "${known%% *}" | LC_ALL=C sort | tail -n 1)" != "$at" ] || put newest "$at $id"
}

# What the node offers, checked. Fails if the node does not answer; says itself what is wrong.
ask() {
  line=$(call '' ro offer) || return 1
  # shellcheck disable=SC2086 # it is a list
  describe $line
  [ "$state" != current ] || accept
}

unpack() { # <directory>
  format=sha1
  [ ${#next_commit} -eq 40 ] || format=sha256
  call '' ro bundle "$bundle" "$size" > "$1/bundle" &&
    git_ init --quiet --bare --template= --object-format=$format "$1/repo.git" &&
    mkdir -p "$1/repo.git/info" &&
    # Over the update's own .gitattributes, so that git changes nothing on the way to the disk; `build`
    # checks that. `diff` comes first because the last one wins, and the update could define a macro
    # of that name.
    echo '* diff -text -eol -crlf -ident -filter -working-tree-encoding' > "$1/repo.git/info/attributes" &&
    git_ --git-dir="$1/repo.git" -c transfer.fsckObjects=true \
      fetch --quiet --no-tags "$1/bundle" '+refs/heads/update:refs/heads/update' &&
    [ "$(git_ --git-dir="$1/repo.git" rev-parse --verify 'refs/heads/update^{commit}')" = "$next_commit" ] &&
    git_ --git-dir="$1/repo.git" ls-tree -r --full-tree update > "$1/repo.git/files" || return 1
  # Links and submodules would bring in what no diff shows.
  if grep -qv '^100[67][45][45] blob ' "$1/repo.git/files"; then
    say "The update holds something other than plain files."
    # Asking again changes nothing.
    put failed "$id" || true
    return 1
  fi
}

# Checks the update out beside this version and installs it there. What is on the disk must be, byte
# for byte, what the commit holds and `show` printed.
build() {
  rm -rf "${next:?}/src" "${next:?}/schwartz-worker" && mkdir "$next/src" &&
    git_ --git-dir="$next/repo.git" --work-tree="$next/src" checkout --quiet --force update -- . &&
    sed 's/^[^ ]* blob \([0-9a-f]*\).*/\1/' "$next/repo.git/files" > "$next/wanted" &&
    (cd "$next/src" && cut -f 2- "$next/repo.git/files" |
      git_ --git-dir="$next/repo.git" hash-object --no-filters --stdin-paths) > "$next/found" &&
    cmp "$next/wanted" "$next/found" || return 1
  # shellcheck disable=SC2086 # the variant is one word or none
  PATH="$path" SCHWARTZ_COMMAND="$new" SCHWARTZ_COMMIT="$next_commit" SCHWARTZ_UPDATE="$id" \
    SCHWARTZ_REPO="$next/repo.git" sh "$next/src/apps/worker/install.sh" $variant < /dev/null
}

# Gets the update into a repository of its own. Runs nothing of it.
fetch() {
  if [ ! -d "$next/repo.git" ]; then
    command -v git > /dev/null || {
      say "Install Git first, which reads the update: sudo apt install git"
      return 1
    }
    mkdir -p "$next" && work=$(mktemp -d "$next/new.XXXXXX") || return 1
    if unpack "$work" && mv "$work/repo.git" "$next/repo.git"; then
      rm -rf "${work:?}"
    else
      rm -rf "${work:?}"
      say "The update could not be fetched. This machine keeps the version it has."
      return 1
    fi
  fi
  accept
}

# Whether the update's own history has the commit that this machine runs.
forward() {
  [ -n "$commit" ] &&
    git_ --git-dir="$next/repo.git" merge-base --is-ancestor "$commit" update 2> /dev/null
}
not_forward="The update does not contain what this machine runs: it goes back, or comes from a fork."

# Whether what allowed this installation still stands.
allowed() {
  [ "$(get key)" = "$key" ] || return 1
  if [ "$state" = approved ]; then
    case $(get approved) in "$id "*) ;; *) return 1 ;; esac
  else
    [ "$(get mode)" = automatic ]
  fi
}

give_up() {
  say "The release key or the mode of this machine was changed meanwhile, so update $(short "$id") is not installed."
  exec "$self" run
}

# Puts the worker's data back as it was before the trial of an update.
undo() { # <id>
  [ -z "$engine" ] || "$engine" rm -f "$trial_name" > /dev/null 2>&1 || true
  call '' rw home restore ||
    fail "The worker's data could not be put back as it was before the update. Start the worker again to retry."
  drop trial
}

# Not tried again until the operator approves it anew, or the owner signs another.
mark_failed() { # <id>
  put failed "$1" || true
  handled "$1"
}

# Ends the approval of this update. There may be one of another by now.
handled() { # <id>
  case $(get approved) in "$1 "*) drop approved ;; esac
}

# Whether $pid ends within so many seconds.
ended() { # <seconds>
  left=$1
  while kill -0 "$pid" 2> /dev/null; do
    [ "$left" -gt 0 ] || return 1
    sleep 1
    left=$((left - 1))
  done
}

# Runs a command for at most so many seconds, then ends it.
limited() { # <seconds> <command>...
  limit=$1
  shift
  "$@" < /dev/null >&2 &
  pid=$!
  trap 'kill "$pid" 2> /dev/null; exit 1' TERM INT HUP
  passed=no
  if ended "$limit"; then
    if wait "$pid"; then passed=yes; fi
  else
    say "It took too long."
    kill "$pid" 2> /dev/null || true
    ended 20 || kill -KILL "$pid" 2> /dev/null || true
    wait "$pid" 2> /dev/null || true
  fi
  trap - TERM INT HUP
  [ "$passed" = yes ]
}

# Builds the update beside this version, tries it, and becomes it. Comes back if that fails.
# ponytail: takes for granted that nobody starts a second worker meanwhile. That one would call the
# trial interrupted and undo it; if it ever matters, lock $settings.
install_update() {
  fetch || return 0
  new="$next/schwartz-worker"
  if [ ! -x "$new" ]; then
    say "Installing update $(short "$id"), commit $next_commit..."
    build >&2 || {
      mark_failed "$id"
      say "Update $(short "$id") could not be built. This machine keeps the version it has."
      return 0
    }
  fi
  allowed || give_up
  saved=0
  call '' rw home save || saved=$?
  if [ "$saved" = 2 ]; then
    mark_failed "$id"
    if [ -n "$engine" ]; then
      again="\`$engine volume rm schwartz-worker\`"
    else
      again="\`rm -r '$data/home'\`"
    fi
    say "Update $(short "$id") was not tried, because the worker's data could not be copied first; the line above says why. If the disk is full, make room. If not, something spoiled the data. Begin again without it: stop the worker, run $again, then join again with a new command from the console. Models are downloaded again. Then approve the update again."
    return 0
  fi
  # Another worker uses the data.
  [ "$saved" = 0 ] || return 0
  # Flushed: a power cut must not keep what the trial did and lose the mark that undoes it.
  put trial "$id" && sync || return 0
  say "Trying update $(short "$id")..."
  if limited "${TRIAL_SECONDS:-300}" "$new" run --trial; then
    cp "$new" "$self.tmp"
    sync
    if ! allowed; then
      rm -f "${self:?}.tmp"
      undo "$id"
      give_up
    fi
    mv "$self.tmp" "$self"
    say "Updated to commit $next_commit."
    clean
    exec "$self" run
  fi
  undo "$id"
  allowed || give_up
  mark_failed "$id"
  say "Update $(short "$id") did not work on this machine and was undone. It goes on with the version it had."
  # One approved meanwhile, or another mode. What asked for a restart may have gone with the data that
  # was put back.
  if [ -n "$(get approved)" ] || [ "$(get mode)" != "$mode" ]; then exec "$self" run; fi
}

# Deletes every version but the new one, the one before it, and the one the operator read last. Of
# images, only what has the label of the worker's Dockerfile, or the tag of a deleted version.
clean() {
  last_shown=$(get shown)
  for each in "$versions"/*; do
    old=${each##*/}
    case $old in
      "$id" | "${update:-none}" | "${last_shown%% *}") continue ;;
    esac
    [ -z "$engine" ] || "$engine" image rm "schwartz-worker:$(short "$old")" > /dev/null 2>&1 || true
    rm -rf "${versions:?}/${old:?}"
  done
  [ -n "$engine" ] || return 0
  # The first version has no directory. Podman puts localhost/ before the name.
  "$engine" image ls --filter label=schwartz-worker --format '{{.Repository}}:{{.Tag}}' |
    while read -r each; do
      case ${each#localhost/} in
        "$image" | "$image:latest" | "schwartz-worker:$(short "$id")") ;;
        "schwartz-worker:$(short "${last_shown:-none}")") ;;
        schwartz-worker:*) "$engine" image rm "$each" > /dev/null 2>&1 || true ;;
      esac
    done
  # Untagged ones: build stages, and what an installation by hand replaced.
  "$engine" image prune --force --filter label=schwartz-worker > /dev/null 2>&1 || true
}

# Finishes what an earlier start began: a trial that this version passed, or one that was cut short.
settle() {
  tried=$(get trial)
  [ -n "$tried" ] || return 0
  if [ "$tried" = "$update" ]; then
    call '' rw home forget && handled "$tried" && drop trial
  else
    undo "$tried"
    mark_failed "$tried"
    say "Update $(short "$tried") was interrupted while it was tried, and was undone."
  fi
}

# Whether there is an update to install now.
due() {
  approved=$(get approved)
  if [ -n "$approved" ]; then
    # shellcheck disable=SC2086 # it is a list
    describe approved $approved
    return
  fi
  [ "$mode" = automatic ] && ask && [ "$state" = waiting ] &&
    [ "$(get held)" != "$id $commit" ] && fetch || return 1
  forward && return
  put held "$id $commit" || true
  say "$not_forward So it waits for your approval, in automatic mode too: schwartz-worker update show"
  return 1
}

run() {
  # Approvals from now on are for the next start.
  export RESTART_SEEN
  settle
  if due; then install_update; fi
  call exec rw run
}

page() {
  if [ -t 1 ] && command -v less > /dev/null; then LESS='' LESSOPEN='' LESSSECURE=1 less; else cat; fi
}

# Git in the update's repository, which also finds what is only in the one this machine runs from.
in_update() {
  GIT_ALTERNATE_OBJECT_DIRECTORIES=${repo:+$repo/objects} git_ --git-dir="$next/repo.git" "$@"
}

# What neither the build of the worker nor its program uses. Whatever is not named here is shown first.
elsewhere='.github apps/console apps/site docs packages/artifact-store packages/contracts/test
packages/db-schema packages/worker-core/test services tools'

difference() { # <option or path>...
  in_update diff --no-color --no-ext-diff --no-textconv --no-renames "$@"
}

# What can run here, then the rest. Every change is in one of the three.
in_order() {
  echo "==== WHAT CAN RUN ON THIS MACHINE ===="
  echo
  set -- .
  for each in $elsewhere; do set -- "$@" ":(exclude)$each"; done
  difference --text "$old" update -- "$@" || return 1
  # pnpm reads the first two in every package, and may run what they name. In other letters than plain
  # ASCII a disk may take a name for one of them: a Mac opens U+212A as a k.
  set --
  for each in $elsewhere; do
    set -- "$@" ":(glob,icase)$each/**/package.*" ":(glob,icase)$each/**/.*" \
      ":(glob,icase)$each/**/*[! -~]*" ":(glob,icase)$each/**/*[! -~]*/**"
  done
  difference --text "$old" update -- "$@" || return 1
  echo
  echo "==== THE REST ===="
  echo "In directories that the worker does not use, unless something above, or in the version that runs now, makes it use them:"
  # shellcheck disable=SC2086 # it is a list
  echo $elsewhere
  echo
  # shellcheck disable=SC2086 # it is a list
  set -- $elsewhere
  for each in $elsewhere; do
    set -- "$@" ":(exclude,glob,icase)$each/**/package.*" ":(exclude,glob,icase)$each/**/.*" \
      ":(exclude,glob,icase)$each/**/*[! -~]*" ":(exclude,glob,icase)$each/**/*[! -~]*/**"
  done
  difference --text "$old" update -- "$@"
}

# Everything the update changes. Fails if git cannot show all of it.
changes() {
  echo "Update $id"
  echo "signed at $at, commit $next_commit"
  forward || echo "$not_forward It is installed only if you approve it, in automatic mode too."
  old=$commit
  if [ -z "$old" ] || ! in_update cat-file -e "$old^{commit}" 2> /dev/null; then
    echo "What this machine runs now is not in a repository here, so this is all of the source."
    # The empty tree.
    old=$(git_ --git-dir="$next/repo.git" hash-object -t tree /dev/null) || return 1
    range=update
  else
    echo "from commit $old, which this machine runs now"
    if in_update merge-base --is-ancestor update "$old"; then
      echo "This goes BACK to an earlier commit."
    fi
    range="$old..update"
  fi
  echo
  in_update log --no-color --no-show-signature --date=short --format='%h %ad %an: %s' "$range" &&
    echo &&
    difference --stat=400 "$old" update &&
    echo &&
    in_order
}

show() {
  ask || exit 1
  case $state in
    waiting | failed) ;;
    *) fail "There is no update to show." ;;
  esac
  fetch || exit 1
  # Control characters, and letters that only look like others, could mislead whoever reads this in a
  # terminal: only plain ASCII gets through. The locale matters to `cat -v` on a Mac. A few bytes can
  # unpack to a diff that fills the disk, hence the limit: 128 MiB, or 256 where blocks count double.
  (ulimit -f 262144 && changes > "$next/changes.raw" &&
    LC_ALL=C cat -v "$next/changes.raw" > "$next/changes") || {
    rm -f "${next:?}/changes.raw" "${next:?}/changes"
    fail "The update cannot be shown in full, so do not approve it. Tell the node's owner."
  }
  rm -f "${next:?}/changes.raw"
  page < "$next/changes"
  put shown "$id $at $next_commit $bundle $size"
  say ""
  say "If you agree with all of it: schwartz-worker update approve $(short "$id")"
  say "None of it has run. This text is in $next/changes, and the files in the git repository $next/repo.git."
}

# The running worker ends after its job, and the service manager starts this command again.
# The mark is new each time; `run` hands over the last one it knew.
restart() {
  put restart "$(date +%s)-$$" && call '' rw restart "$(get restart)" ||
    say "Restart the worker for this to take effect."
}

approve() { # <id>
  [ ${#1} -ge 12 ] || fail "Give at least 12 characters of the id."
  shown=$(get shown)
  case $shown in
    "$1"*) ;;
    *) fail "That is not the update you were shown last. Read it first: schwartz-worker update show" ;;
  esac
  # shellcheck disable=SC2086 # it is a list
  describe approved $shown
  [ -d "$next/repo.git" ] || fail "Its files are gone. Read it again: schwartz-worker update show"
  if [ "$(get failed)" = "$id" ]; then
    drop failed
    rm -rf "${next:?}/src" "${next:?}/schwartz-worker"
  fi
  put approved "$shown"
  restart
  say "Approved. The worker finishes its job, then installs update $(short "$id"). If it is not running, it does so when you start it."
}

set_mode() { # <mode>
  case $1 in
    approve) text="Updates wait for your approval." ;;
    automatic) text="From now on this machine installs every update signed with its release key, without asking. Whoever holds that key can run anything here with your rights." ;;
    *) fail "The mode is approve or automatic." ;;
  esac
  put mode "$1"
  mode=$1
  restart
  say "$text"
}

trust() { # <key>
  call '' ro release-key "$1" || exit 1
  if [ "$key" = "$1" ]; then
    # Repeated, perhaps because it was stopped before it told the running worker.
    restart
    say "This machine already trusts this key."
    return
  fi
  # From an earlier time, if this key was trusted before.
  rm -f "${settings:?}/$1/approved" "${settings:?}/$1/shown"
  put key "$1" || fail "The key could not be saved."
  key=$1
  restart
  say "From now on this machine takes only updates signed with this key. Its words are above, for the owner to confirm."
}

status() {
  say "This machine runs ${commit:-a version of an unknown commit}."
  if [ "$mode" = automatic ]; then
    say "Updates are installed without asking, if they contain the version this machine runs."
  else
    say "Updates wait for your approval."
  fi
  if [ -n "$key" ]; then
    say "It takes updates signed with the release key that has these words:"
    call '' ro release-key "$key"
  fi
  ask || exit 1
  case $state in
    nothing) say "The node offers no update." ;;
    current) say "The node offers no other version. Nothing to do." ;;
  esac
}

join() {
  offered=''
  for each in "$@"; do
    case $each in --release-key=*) offered=${each#*=} ;; esac
  done
  pinned=$key
  if [ -n "$pinned" ] && [ -n "$offered" ] && [ "$pinned" != "$offered" ]; then
    fail "This command names another release key than the one this machine trusts, so nothing was done. Ask the node's owner, by phone or message. Perhaps they changed the key: then run \`schwartz-worker update trust <key>\` with the one they give you, and this command again. Perhaps the code you installed belongs to another node, or is a fork that kept the key of the project it came from: then they have to send you a new line to install with. If neither is so, the node may have been taken over."
  fi
  call '' rw "$@"
  if [ -n "$pinned" ] || [ -z "$offered" ]; then return; fi
  # In one step that never replaces: the operator may have pinned a key meanwhile (SPEC §4.16).
  put key.offered "$offered"
  ln "$(where key.offered)" "$(where key)" 2> /dev/null || true
  drop key.offered
  pinned=$(get key)
  [ -n "$pinned" ] || fail "The release key could not be saved."
  [ "$pinned" = "$offered" ] ||
    fail "The words above are not those of the key this machine trusts: you set another while it was joining, and yours was kept. To see its words: schwartz-worker update"
}

# Reads what else was typed or pasted, so that it does not reach the shell when this ends. Meanwhile a
# pasted Ctrl-C is a character like any other. It ends at a pause of a second (SPEC §4.3).
drain() {
  [ -t 0 ] || return 0
  trap '' TERM INT HUP QUIT TSTP
  modes=$(stty -g)
  stty -icanon -echo -isig min 0 time 10 && cat > /dev/null || true
  stty "$modes"
  end_on_signals
}
# Through EXIT, which drains. Ctrl-Z would hand the terminal to the shell, so it does nothing.
end_on_signals() {
  trap 'exit 130' TERM INT HUP QUIT
  trap '' TSTP
}

# Joins the node, step by step. The console's command is data here: no shell sees what was copied from
# a page (SPEC §4.3).
guide() {
  trap drain EXIT
  end_on_signals
  # Without the terminal: a container would take what was typed ahead. In a subshell: this one ends with
  # its input as it is then, and `drain` needs the terminal.
  (call '' rw doctor --joining) < /dev/null || fail "
This machine cannot join yet. Do what is said above, then run this again."
  say "This machine can run the worker."
  printf '\nOpen your node in a browser, press "Add machine", and paste the command it shows here:\n> ' >&2
  IFS= read -r line || [ -n "$line" ] || fail "Nothing was pasted."
  LC_ALL=C
  line=$(printf %s "$line" | tr -d '\r' | sed 's/^[[:blank:]]*//; s/[[:blank:]]*$//')
  case $line in
    'schwartz-worker enroll --'*) ;;
    *) fail "That is not the console's command, which starts with \`schwartz-worker enroll\`. Nothing was run. To try again: schwartz-worker join" ;;
  esac
  case $line in
    *[!A-Za-z0-9.:/_=\ -]*) fail "The command holds something that does not belong there, and nothing of it was run. The node may have been taken over: tell its owner, by phone or message." ;;
  esac
  set -f
  # shellcheck disable=SC2086 # only the characters above, split at spaces
  set -- ${line#schwartz-worker }
  set +f
  (join "$@") < /dev/null
  drain
  call '' rw model choose || true
  case $(service_state) in
    none) say "
Last step, to run the worker now and whenever this machine is on: schwartz-worker service install" ;;
    # It ran as what the machine was before.
    *) service_install ;;
  esac
}

# --- The service ---

unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/schwartz-worker.service"
plist="$HOME/Library/LaunchAgents/schwartz-worker.plist"
service_log="$HOME/Library/Logs/schwartz-worker.log"
job="gui/$(id -u)/schwartz-worker"
[ "$(uname -s)" != Darwin ] || unit=''

# Whether a service of this user may use the engine. A terminal may be allowed what it is not: the user's
# systemd keeps the groups it was started with, until the machine or WSL starts again.
service_may() {
  [ -z "$engine" ] ||
    systemd-run --user --quiet --wait --pipe sh -c "$engine info" > /dev/null 2>&1 < /dev/null
}

lingers() {
  case $(loginctl show-user "$(id -un)" --property=Linger 2> /dev/null) in *yes) ;; *) return 1 ;; esac
}

service_state() { # none, stopped, denied, until-logout or running
  if [ -z "$unit" ]; then
    if [ ! -e "$plist" ]; then
      echo none
    elif launchctl print "$job" 2> /dev/null | grep -q 'state = running'; then
      echo running
    else
      echo stopped
    fi
  elif [ ! -e "$unit" ]; then
    echo none
  elif ! systemctl --user is-active --quiet schwartz-worker 2> /dev/null; then
    if service_may; then echo stopped; else echo denied; fi
  elif lingers; then
    echo running
  else
    echo until-logout
  fi
}

show_log() {
  if [ -n "$unit" ]; then
    say "To see what it does: journalctl --user -u schwartz-worker -f"
  else
    say "To see what it does: tail -f ~/Library/Logs/schwartz-worker.log"
  fi
}

service_unload() {
  if [ -n "$unit" ]; then
    systemctl --user disable --quiet --now schwartz-worker 2> /dev/null || true
  elif launchctl print "$job" > /dev/null 2>&1; then
    launchctl bootout "$job" || true
    # It comes back before the worker has ended, and nothing can take its place until then.
    waited=0
    while launchctl print "$job" > /dev/null 2>&1; do
      [ $waited -lt 70 ] || fail "The worker does not end."
      sleep 1
      waited=$((waited + 1))
    done
  fi
}

service_install() {
  if [ -n "$unit" ]; then
    systemctl --user show-environment > /dev/null 2>&1 ||
      fail "systemd does not run for this user, so there is nothing to start the worker with. On Windows: put these two lines in /etc/wsl.conf, run \`wsl --shutdown\` in Windows, and open Ubuntu again:

  [boot]
  systemd=true

On another system without it, have yours run \`$self run\` and start it again whenever it ends."
    service_may ||
      fail "Services of this user may not use $engine yet, though this terminal may. Restart the machine (Windows: run \`wsl --shutdown\`, then open Ubuntu again), then run this again."
    mkdir -p "${unit%/*}"
    cat > "$unit.new" << END
[Unit]
Description=schwartz worker

[Service]
ExecStart=%h/.local/bin/schwartz-worker run
Restart=always
RestartSec=10
TimeoutStopSec=60

[Install]
WantedBy=default.target
END
    if [ -e "$unit" ] && ! cmp -s "$unit" "$unit.new"; then
      mv "$unit" "$unit.old"
      say "There was another service file. It is now $unit.old."
    fi
    mv "$unit.new" "$unit"
    systemctl --user daemon-reload
    systemctl --user enable --quiet schwartz-worker
    systemctl --user restart schwartz-worker
    lingers || loginctl enable-linger 2> /dev/null || {
      say "To start it with the machine, without a login, this needs your password:"
      sudo loginctl enable-linger "$(id -un)" ||
        fail "The worker runs, but only until you log out. To change that: sudo loginctl enable-linger $(id -un)"
    }
    say "The worker runs, now and whenever this machine is on."
  else
    service_unload
    mkdir -p "${plist%/*}" "${service_log%/*}"
    rm -f "$plist"
    plutil -create xml1 "$plist"
    plutil -insert Label -string schwartz-worker "$plist"
    # caffeinate keeps the Mac awake.
    plutil -insert ProgramArguments -json '["/usr/bin/caffeinate","-i"]' "$plist"
    plutil -insert ProgramArguments.2 -string "$self" "$plist"
    plutil -insert ProgramArguments.3 -string run "$plist"
    plutil -insert RunAtLoad -bool true "$plist"
    plutil -insert KeepAlive -bool true "$plist"
    plutil -insert ThrottleInterval -integer 10 "$plist"
    plutil -insert ExitTimeOut -integer 60 "$plist"
    plutil -insert StandardOutPath -string "$service_log" "$plist"
    plutil -insert StandardErrorPath -string "$service_log" "$plist"
    launchctl bootstrap "${job%/*}" "$plist" ||
      fail "launchd did not take the service. It needs you to be logged in at the Mac itself, not only over SSH."
    say "The worker runs, now and whenever you are logged in."
  fi
  show_log
}

service_remove() {
  service_unload
  if [ -n "$unit" ]; then
    rm -f "$unit"
    systemctl --user daemon-reload 2> /dev/null || true
    ! lingers ||
      say "Your services still start without a login. If you need that for nothing else: sudo loginctl disable-linger $(id -un)"
  else
    rm -f "$plist"
  fi
}

service() {
  case $1 in
    install) service_install ;;
    remove)
      service_remove
      say "The service is removed. The worker runs only while you run it: schwartz-worker run"
      ;;
    status)
      state=$(service_state)
      case $state in
        none) fail "There is no service. To make one: schwartz-worker service install" ;;
        stopped) say "The service is there, but the worker does not run." ;;
        denied) say "The service may not use $engine. Restart the machine." ;;
        until-logout) say "The worker runs, but only until you log out. To change that: sudo loginctl enable-linger $(id -un)" ;;
        running) say "The worker runs, as a service." ;;
      esac
      show_log
      case $state in running | until-logout) ;; *) exit 1 ;; esac
      ;;
    *) fail "usage: schwartz-worker service [install | status | remove]" ;;
  esac
}

# The names that installing gave to images: Podman puts a host before them.
our_images() {
  "$engine" images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(localhost/)?schwartz-worker:' || true
}

# Deletes what installing made. The machine's identity, its pinned key and its models go only on a yes.
uninstall() {
  service_remove
  if [ -n "$engine" ]; then
    runs=$("$engine" ps -q --filter volume=schwartz-worker)
  else
    # The lock that the worker holds on its data. A Mac has this program.
    runs=''
    [ ! -d "$data/home" ] || sqlite3 "$data/home/lock" 'BEGIN EXCLUSIVE' > /dev/null 2>&1 || runs=yes
  fi
  [ -z "$runs" ] || fail "The worker still runs, so nothing more was deleted. Stop it, then run this again."
  if [ -z "$engine" ]; then place="$data/home"; else place="the $engine volume schwartz-worker"; fi
  printf 'Also delete the identity of this machine and its models? Say yes if it leaves the node for good, and revoke it in the console too. Otherwise they stay in %s, and installing again brings the machine back. [yes/No] ' "$place" >&2
  IFS= read -r answer || answer=''
  if [ -n "$engine" ]; then
    for each in $(our_images); do "$engine" image rm "$each" > /dev/null || true; done
    # What the steps of the build left behind, untagged. The label alone would also find an image that
    # someone built on top of ours and named.
    "$engine" image prune --force --filter label=schwartz-worker > /dev/null 2>&1 || true
    [ -z "$(our_images)" ] || fail "Some images could not be deleted; the lines above say why. Then run this again."
  fi
  rm -rf "${versions:?}" "${data:?}/runtimes"
  case $answer in
    yes | YES | Yes | y | Y)
      [ -z "$engine" ] || ! "$engine" volume inspect schwartz-worker > /dev/null 2>&1 ||
        "$engine" volume rm schwartz-worker > /dev/null
      rm -rf "${data:?}"
      say "Deleted the worker, this machine's identity and its models."
      ;;
    *) say "Deleted the worker. The machine's identity and its models are still in $place." ;;
  esac
  rm -f "${self:?}" "$service_log"
  # After an update it ran from a copy of its own, and nobody knows any more where the first one is.
  case $root in
    "$data"/*) say "The directory \`schwartz\` that you installed it from is still there. Delete it if you do not need it." ;;
    *) say "The code it was installed from is still in $root. Delete that directory if you do not need it." ;;
  esac
  [ -z "$engine" ] ||
    say "Two things that other projects may use, too, are left: the image \`node\` that the worker was built on (see \`$engine images --digests\`), and the cache of the build (\`$engine builder prune\` deletes that of all projects)."
  exit 0
}

case "${1:-} ${2:-}" in
  'run ') run ;;
  'join ') guide ;;
  'service '*) service "${2:-}" ;;
  'uninstall ') uninstall ;;
  'doctor '*) call exec rw "$@" "--service=$(service_state)" ;;
  'enroll '*) join "$@" ;;
  'update ') status ;;
  'update show') show ;;
  'update approve') approve "${3:-}" ;;
  'update mode') set_mode "${3:-}" ;;
  'update trust') trust "${3:-}" ;;
  'update '*) fail "usage: schwartz-worker update [show | approve <id> | mode approve|automatic | trust <key>]" ;;
  'weights add' | 'model add')
    if [ -n "$engine" ] && [ $# -eq 3 ]; then with_file "$3" "$1" "$2"; fi
    call exec rw "$@"
    ;;
  'inspect '*)
    if [ -n "$engine" ] && [ $# -eq 2 ]; then with_file "$2" "$1"; fi
    call exec rw "$@"
    ;;
  *) call exec rw "$@" ;;
esac
