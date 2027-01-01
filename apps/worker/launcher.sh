# The `schwartz-worker` command (docs/SPEC.md §5.8). install.sh writes the settings above this line.
#
# It runs on the host and starts the worker's program, on Linux in a container. It also updates the
# worker, because the program cannot: its container has no access to the host, and what decides about
# updates is kept in $data/update, out of its reach. Nothing that a version says is believed there, as an
# update may lie: whatever this command acts on comes from the image that was installed by hand, and its
# form is checked all the same (SPEC §5.2).
#
# On Linux an update never changes this command, and nothing of it runs or is checked out on the host
# (SPEC §5.8). $image and $commit above are those of the installation by hand.
set -eu
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_EXTERNAL_DIFF GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS

settings="${data:?}/update"
versions="${data:?}/versions"
trial_name=schwartz-worker-trial
build_name=schwartz-worker-build
guard=schwartz-worker-guard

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
no_automatic="A Mac has no automatic mode, since no container confines an update there. Updates wait for your approval."
[ -n "$engine" ] || [ "$mode" != automatic ] || mode=approve

# --- Containers (SPEC §5.6) ---

tag() { echo "schwartz-worker:$(short "$1")"; } # <id>
# Where the image that was installed by hand has the program and llama.cpp. That of an update is made
# from it, and has its own in /version.
base=$image
app=/app
runtime=/opt/runtime
use() { # <id> <commit>
  update=$1 commit=$2 repo="$versions/$1/repo.git"
  image=$(tag "$1") app=/version/app runtime=/version/runtime
}
if [ -n "$engine" ]; then
  now=$(get version)
  [ -z "$now" ] || use "${now%% *}" "${now#* }"
fi

# For every container that has code of a version in it, whatever its image says. No memory limit: it
# would stop large models.
limits="--pull=never --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --log-driver none"
# As Podman has it by default. Without cgroups v2 its users could not start with a limit of ours.
[ "$engine" = podman ] || limits="$limits --pids-limit 2048"
# The program in it. The worker writes only to its volume.
program() { # <its directory> <that of llama.cpp>
  echo "--read-only --tmpfs /tmp --workdir $1 --entrypoint node --env NODE_ENV=production" \
    "--env HOME=/home/node --env RUNTIME=llamacpp --env RUNTIME_DIR=$2 --env WORKER_HOME=/data" \
    "--env COPY_WEIGHTS=1 --env GUARDED=1"
}

# This machine's own addresses: whoever connects to one from a container reaches its services, also if
# the address is public. From the kernel, which every Linux lets every user read.
own_addresses() {
  awk '$1 == "|--" { a = $2 } /\/32 host LOCAL/ && !seen[a]++ { printf "%s ", a }' /proc/net/fib_trie 2> /dev/null || true
}
# Runs in the guard, as root with NET_ADMIN and nothing else: <only or all> <addresses> <name servers>
# <this machine's own addresses>.
# A filter, and no routing rules: for a socket bound to an interface Linux goes on without a route.
# Docker writes the servers that it asks from within this network into a comment, "ExtServers".
# shellcheck disable=SC2016 # for the shell in the guard
rules='set -eu
servers=$(grep -E "^nameserver|ExtServers" /etc/resolv.conf | grep -oE "[0-9]+([.][0-9]+){3}" || true)
{
  echo "table inet guard
    delete table inet guard
    table inet guard { chain out { type filter hook output priority 0; policy drop; oifname lo accept"
  for each in $2; do echo "ip daddr $each accept"; done
  for each in $3 $servers; do echo "ip daddr $each meta l4proto { tcp, udp } th dport 53 accept"; done
  for each in $4; do echo "ip daddr $each reject with icmpx admin-prohibited"; done
  [ "$1" = only ] || echo "ip daddr != { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8,
    169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } accept"
  echo "reject with icmpx admin-prohibited; }; }"
} | nft -f -'
# Whether they hold, seen from the worker: <address allowed>... Its nearest forbidden neighbor is the
# gateway, which is this machine. A refusal by the filter comes at once and has this code.
# shellcheck disable=SC2016 # for Node.js
probe='const { readFileSync } = require("node:fs")
const route = readFileSync("/proc/net/route", "utf8").split("\n").map((l) => l.split("\t")).find((r) => r[1] === "00000000")
const gateway = route[2].match(/../g).map((x) => parseInt(x, 16)).reverse().join(".")
const host = process.argv.includes(gateway) ? "198.18.0.1" : gateway
const socket = require("node:net").connect({ host, port: 9 }, () => process.exit(1))
socket.on("error", (e) => process.exit(e.code === "EHOSTUNREACH" ? 0 : 1))
setTimeout(() => process.exit(1), 1500)'

# The only address that $guard lets through, if set.
only=''
# Makes sure that the guard runs and that its rules hold, before each container that uses its network:
# they go with it when it ends, as when the machine or Docker starts again.
# shellcheck disable=SC2086 # a list
guard() {
  allowed=$(get network | tr '\n' ' ')
  policy=all
  [ -z "$only" ] || allowed=$only policy=only
  # Older versions of Docker do not name those they ask from within the network. They have them from here.
  servers=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ { printf "%s ", $2 }' /etc/resolv.conf \
    /run/systemd/resolve/resolv.conf 2> /dev/null) || true
  if ! "$engine" network inspect schwartz-worker > /dev/null 2>&1; then
    "$engine" network create schwartz-worker > /dev/null || true
  fi
  if [ "$("$engine" container inspect --format '{{.State.Running}}' "$guard" 2> /dev/null)" != true ]; then
    # The worker that ended with it could not say why.
    [ "$guard" != schwartz-worker-guard ] || [ -z "$(get guarded)" ] || [ -n "$renewed" ] ||
      say "The network filter had ended, as when Docker or the machine starts again, and the worker ends with it. The filter starts again now."
    [ "$guard" != schwartz-worker-guard ] || put guarded "$made"
    # Without -f: another command may have started it just now.
    "$engine" rm "$guard" > /dev/null 2>&1 || true
    "$engine" run --detach --rm --init --name "$guard" --pull=never --network schwartz-worker \
      --user 0:0 --cap-drop ALL --cap-add NET_ADMIN --security-opt no-new-privileges --read-only \
      --log-driver none --entrypoint sleep "$base" infinity > /dev/null || true
  fi
  "$engine" exec "$guard" sh -c "$rules" rules "$policy" "$allowed" "$servers" "$(own_addresses)" &&
    # As a user of its own, whom the worker in the same process namespace can neither end nor trace.
    "$engine" exec --user 1001:1001 "$guard" node -e "$probe" $allowed && return
  say "The guard that keeps the worker out of your home network does not work; if there are lines above, they say why. Without it the worker does not start."
  return 1
}

# Ends a guard that an earlier installation by hand made: it has that one's image and limits, though its
# rules are set again each time. The kernel ends a worker that uses it, and the service starts that anew.
# Only where a worker starts or the machine joins. What the guard was made of is kept here, not asked of
# the engine, and is written first: whatever goes wrong, no guard is ended at every start.
renewed=''
renew_guard() {
  [ -n "$engine" ] && [ "$(get guarded)" != "$made" ] || return 0
  [ "$("$engine" container inspect --format '{{.State.Running}}' "$guard" < /dev/null 2> /dev/null)" = true ] || return 0
  put guarded "$made" || return 0
  say "The network filter is from an earlier installation, so it starts anew. A worker that runs ends with it, and the service starts it again."
  "$engine" rm --force "$guard" < /dev/null > /dev/null 2>&1 || true
  renewed=yes
}

# call <exec or nothing> <rw or none: the worker's data> <arguments of the program>...
# shellcheck disable=SC2046,SC2086 # some are lists, or nothing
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
  UPDATE_APPROVED=$(get approved)
  UPDATE_APPROVED=${UPDATE_APPROVED%% *}
  WORKER_COMMIT=$commit
  # What was kept at `join` comes before what the worker's data says, which an update can change.
  address=$(get node)
  if [ -n "$engine" ] && [ -n "$address" ]; then
    COORDINATOR_URL=${address% *} COORDINATOR_PUBLIC_KEY=${address##* }
    export COORDINATOR_URL COORDINATOR_PUBLIC_KEY
  fi
  export RELEASE_KEY UPDATE_MODE UPDATE_NEWEST UPDATE_FAILED UPDATE_HELD UPDATE_APPROVED WORKER_COMMIT
  if [ -z "$engine" ]; then
    $how "$node" "$root/apps/worker/src/main.ts" "$@"
    return
  fi
  extra='' from=$image dir=$app llama=$runtime
  [ "$access" != rw ] || extra="$gpus --volume schwartz-worker:/data"
  # Whatever this command acts on, by what it prints or how it ends, never comes from an update.
  case "$1 ${2:-}" in
    'offer '* | 'bundle '* | 'release-key '* | 'home '* | 'restart '* | 'enroll '* | 'node '* | 'doctor --joining')
      from=$base dir=/app llama=/opt/runtime
      ;;
  esac
  case $1 in
    # Putting the data back must not depend on the guard.
    home | restart | release-key) extra="$extra --init --network none" ;;
    *)
      guard || exit 1
      extra="$extra --network container:$guard"
      # In the guard's process namespace the kernel ends the worker when the guard ends. Otherwise it would
      # go on without a network. Not for the others: they must be out of the worker's reach.
      if [ "$1" = run ]; then extra="$extra --pid container:$guard"; else extra="$extra --init"; fi
      ;;
  esac
  # The new version cannot reach the copy of the data that undoing it needs (SPEC §5.8).
  [ "$*" != 'run --trial' ] || extra="$extra --name $trial_name --tmpfs /data/before-update:ro"
  # No terminal is attached, so that JSON on stdout and messages on stderr stay apart.
  $how "$engine" run --rm --interactive $limits $(program "$dir" "$llama") $extra \
    --env ALLOW_HTTP --env POLL_SECONDS --env UPDATE_SECONDS --env RESTART_SEEN \
    --env RELEASE_KEY --env UPDATE_MODE --env UPDATE_NEWEST --env UPDATE_FAILED --env UPDATE_HELD \
    --env UPDATE_APPROVED --env WORKER_COMMIT --env COORDINATOR_URL --env COORDINATOR_PUBLIC_KEY \
    "$from" "$dir/apps/worker/src/main.ts" "$@"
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
  # shellcheck disable=SC2046,SC2086 # lists
  exec "$engine" run --rm --init "$@" $limits $(program "$app" "$runtime") \
    --volume schwartz-worker:/data --network none --security-opt label=disable \
    "$image" "$app/apps/worker/src/main.ts" $command "/host/$name"
}

# --- Updates ---

# Git, with no hooks and none of the user's own settings, which could name programs to run.
git_() {
  HOME="$settings" XDG_CONFIG_HOME="$settings" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false \
    -c protocol.allow=never -c protocol.file.allow=always "$@"
}

hex() { # <text> <length>
  case $1 in *[!0123456789abcdef]*) return 1 ;; esac
  [ ${#1} -eq "$2" ]
}
# Whether that time is past, or a day ahead at most, as a clock may be off. The second way is a Mac's.
past() { # <time>
  case $1 in
    [0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-6][0-9].[0-9][0-9][0-9]Z) ;;
    *) return 1 ;;
  esac
  limit=$(($(date +%s) + 86400))
  limit=$(date -u -d "@$limit" +%Y-%m-%dT%H:%M:%S 2> /dev/null || date -u -r "$limit" +%Y-%m-%dT%H:%M:%S) || return 1
  [ "$(printf '%s\n' "$1" "$limit" | LC_ALL=C sort | tail -n 1)" = "$limit" ]
}

# Takes in what is known of an update: "<state>", or "<state> <id> <signed at> <commit> <bundle> <size>".
# Of anything else it takes nothing: paths are made of this.
describe() { # <line>
  id='' at='' next_commit='' bundle='' size='' next=''
  set -f
  # shellcheck disable=SC2086 # it is a list
  set -- $1
  set +f
  state=${1:-}
  case "$# $state" in
    '1 nothing' | '1 refused' | '1 no-key') return ;;
    '6 current' | '6 waiting' | '6 failed' | '6 approved') ;;
    *) return 1 ;;
  esac
  hex "$2" 64 && past "$3" && { hex "$4" 40 || hex "$4" 64; } && hex "$5" 64 || return 1
  # At most what the node takes of a push (SPEC §5.9): 512 MiB.
  case $6 in '' | 0* | *[!0123456789]* | ??????????*) return 1 ;; esac
  [ "$6" -le 536870912 ] || return 1
  id=$2 at=$3 next_commit=$4 bundle=$5 size=$6 next="$versions/$2"
}

# Remembers the update's time, unless a later one is known already.
accept() {
  known=$(get newest)
  [ "$(printf '%s\n' "$at" "${known%% *}" | LC_ALL=C sort | tail -n 1)" != "$at" ] || put newest "$at $id"
}

# What the node offers, checked. Fails if the node does not answer; says itself what is wrong.
ask() {
  # Never from the worker's data: an update could name another node there, or a pipe that never ends.
  [ -z "$engine" ] || [ -n "$(get node)" ] || {
    say "This machine has not joined a node since its schwartz-worker command was installed, so it asks for no updates. To join, also again: schwartz-worker join"
    return 1
  }
  line=$(call '' none offer) || return 1
  describe "$line" || {
    say "What is offered as an update has an odd form, so it is left alone. Tell the node's owner."
    return 1
  }
  [ "$state" != current ] || accept
}

unpack() { # <directory>
  format=sha1
  [ ${#next_commit} -eq 40 ] || format=sha256
  call '' none bundle "$bundle" "$size" > "$1/bundle" &&
    git_ init --quiet --bare --template= --object-format=$format "$1/repo.git" &&
    mkdir -p "$1/repo.git/info" &&
    # Over the update's own .gitattributes, so that git changes or leaves out nothing on the way to the
    # disk or into an archive. `diff` comes first because the last one wins, and the update could define a macro
    # of that name.
    echo '* diff -text -eol -crlf -ident -filter -working-tree-encoding -export-ignore -export-subst' > "$1/repo.git/info/attributes" &&
    git_ --git-dir="$1/repo.git" -c transfer.fsckObjects=true \
      fetch --quiet --no-tags "$1/bundle" '+refs/heads/update:refs/heads/update' &&
    [ "$(git_ --git-dir="$1/repo.git" rev-parse --verify 'refs/heads/update^{commit}')" = "$next_commit" ] || return 1
  # A few bytes can name files without end, or hold huge ones. 128 MiB, or 256 where the shell's blocks count
  # double.
  if ! (ulimit -f 262144 && git_ --git-dir="$1/repo.git" ls-tree -r --full-tree update > "$1/repo.git/files"); then
    say "The update holds too many files."
    put failed "$id" || true
    return 1
  fi
  # Links and submodules would bring in what no diff shows.
  if grep -qv '^100[67][45][45] blob ' "$1/repo.git/files"; then
    say "The update holds something other than plain files."
    # Asking again changes nothing.
    put failed "$id" || true
    return 1
  fi
}

# Runs in a container, from the image that was installed by hand: <variant>. Its input is the commit.
# Scripts and hooks are off, but what is relied on is the container: it has the worker's limits and
# network, and none of its data.
# ponytail: each update downloads a llama.cpp build that is not the installed one, until the next
# installation by hand; share it between versions if that matters.
# shellcheck disable=SC2016 # for the shell in there
recipe='set -euf
cd /version
mkdir app
tar -xf - -C app
rows() { awk -v v="$1" "\$1 == \"base\" { base = \$2 } \$1 == v { printf \"%s/%s %s \", base, \$2, \$3 }" "$2"; }
wanted=$(rows "$1" app/apps/worker/image/runtimes.txt)
[ -n "$wanted" ] || { echo "It names no llama.cpp build for $1." >&2; exit 1; }
if [ "$wanted" = "$(rows "$1" /opt/runtimes.txt)" ]; then
  ln -s /opt/runtime runtime
else
  node /opt/fetch-runtime.mjs /version/runtime $wanted
fi
cd app
CI=true HOME=/tmp /pnpm/node_modules/.bin/pnpm install --prod --frozen-lockfile --store-dir /tmp/store \
  --ignore-scripts --ignore-pnpmfile --pm-on-fail=ignore --runtime-on-fail=ignore --filter "@schwartz/worker..."
test -f apps/worker/src/main.ts'

# Whether the update is built.
built() {
  if [ -n "$engine" ]; then
    "$engine" image inspect "$(tag "$id")" > /dev/null 2>&1
  else
    [ -x "$next/schwartz-worker" ]
  fi
}

build() {
  if [ -z "$engine" ]; then
    build_mac
    return
  fi
  if ! guard || ! (ulimit -f 262144 && git_ --git-dir="$next/repo.git" archive --format=tar --output="$next/tar" update); then
    rm -f "${next:?}/tar"
    return 1
  fi
  "$engine" rm --force "$build_name" > /dev/null 2>&1 || true
  # The image exists only once all of it is there.
  made=0
  # Two hours: with CUDA there may be 840 MB to download.
  limited 7200 build_inside &&
    "$engine" commit "$build_name" "$(tag "$id")" > /dev/null || made=1
  "$engine" rm --force "$build_name" > /dev/null 2>&1 || true
  rm -f "${next:?}/tar"
  return $made
}

# shellcheck disable=SC2086 # a list
build_inside() {
  exec "$engine" run --interactive --init --name "$build_name" $limits --network "container:$guard" --tmpfs /tmp \
    --workdir / --entrypoint sh "$base" -c "$recipe" recipe "$variant" < "$next/tar"
}

# Checks the update out beside this version and installs it there. What is on the disk must be, byte
# for byte, what the commit holds and `show` printed.
build_mac() {
  rm -rf "${next:?}/src" "${next:?}/schwartz-worker" && mkdir "$next/src" &&
    git_ --git-dir="$next/repo.git" --work-tree="$next/src" checkout --quiet --force update -- . &&
    sed 's/^[^ ]* blob \([0-9a-f]*\).*/\1/' "$next/repo.git/files" > "$next/wanted" &&
    (cd "$next/src" && cut -f 2- "$next/repo.git/files" |
      git_ --git-dir="$next/repo.git" hash-object --no-filters --stdin-paths) > "$next/found" &&
    cmp "$next/wanted" "$next/found" || return 1
  # shellcheck disable=SC2086 # the variant is one word or none
  PATH="$path" SCHWARTZ_COMMAND="$next/schwartz-worker" SCHWARTZ_COMMIT="$next_commit" \
    SCHWARTZ_UPDATE="$id" SCHWARTZ_REPO="$next/repo.git" \
    sh "$next/src/apps/worker/install.sh" $variant < /dev/null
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

# Whether this command can install and run it (SPEC §5.8). On a Mac the update brings its own.
command_will_do() {
  [ -n "$engine" ] || return 0
  needs=$(git_ --git-dir="$next/repo.git" show update:apps/worker/host 2> /dev/null | head -c 9) || return 1
  case $needs in '' | *[!0-9]* | ???????*) return 1 ;; esac
  [ "$needs" -le "$host" ]
}
by_hand="Update by hand this time: this one needs a newer schwartz-worker command than you have, and no update can change that command. Ask the node's owner, by phone or message, for the line that installs it. This machine keeps its identity, settings and models, and until then the version it has."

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

# The new version, for a trial. Only in a subshell.
try() {
  [ -n "$engine" ] || exec "$next/schwartz-worker" run --trial
  use "$id" "$next_commit"
  call exec rw run --trial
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
  if ! built; then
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
  if limited "${TRIAL_SECONDS:-300}" try; then
    [ -n "$engine" ] || cp "$next/schwartz-worker" "$self.tmp"
    sync
    if ! allowed; then
      rm -f "${self:?}.tmp"
      undo "$id"
      give_up
    fi
    if [ -n "$engine" ]; then put version "$id $next_commit"; else mv "$self.tmp" "$self"; fi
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
    [ -z "$engine" ] || "$engine" image rm "$(tag "$old")" > /dev/null 2>&1 || true
    rm -rf "${versions:?}/${old:?}"
  done
  [ -n "$engine" ] || return 0
  # What was installed by hand stays: every version is made from it. Podman puts localhost/ before the name.
  "$engine" image ls --filter label=schwartz-worker --format '{{.Repository}}:{{.Tag}}' |
    while read -r each; do
      case ${each#localhost/} in
        "$base" | "$base:latest" | "$image" | "$(tag "$id")" | "$(tag "${last_shown:-none}")") ;;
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
    describe "approved $approved"
    return
  fi
  [ "$mode" = automatic ] && ask && [ "$state" = waiting ] &&
    [ "$(get held)" != "$id $commit" ] && fetch || return 1
  if ! command_will_do; then
    why=$by_hand
  elif forward; then
    return
  else
    why="$not_forward So it waits for your approval, in automatic mode too: schwartz-worker update show"
  fi
  put held "$id $commit" || true
  say "$why"
  return 1
}

run() {
  # Approvals from now on are for the next start.
  export RESTART_SEEN
  [ "$(get mode)" = "$mode" ] || [ -n "$engine" ] || say "$no_automatic"
  # What a build that was stopped left behind. Without --force one that runs stays.
  [ -z "$engine" ] || "$engine" rm "$build_name" > /dev/null 2>&1 || true
  renew_guard
  settle
  if due; then install_update; fi
  call exec rw run < /dev/null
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
  if [ -n "$engine" ]; then
    echo "==== WHAT CAN RUN IN THE WORKER'S CONTAINER ===="
    echo "Nothing of this update runs outside it. install.sh, launcher.sh and Dockerfile in apps/worker count only if you install by hand."
  else
    echo "==== WHAT CAN RUN ON THIS MACHINE ===="
  fi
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
  command_will_do || fail "
$by_hand"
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
  describe "approved $shown" || fail "Read it again: schwartz-worker update show"
  [ -d "$next/repo.git" ] || fail "Its files are gone. Read it again: schwartz-worker update show"
  if [ "$(get failed)" = "$id" ]; then
    drop failed
    rm -rf "${next:?}/src" "${next:?}/schwartz-worker"
    [ -z "$engine" ] || "$engine" image rm "$(tag "$id")" > /dev/null 2>&1 || true
  fi
  put approved "$shown"
  restart
  say "Approved. The worker finishes its job, then installs update $(short "$id"). If it is not running, it does so when you start it."
}

set_mode() { # <mode>
  case $1 in
    approve) text="Updates wait for your approval." ;;
    automatic)
      [ -n "$engine" ] || fail "$no_automatic"
      text="From now on this machine installs every update signed with its release key, without asking. Whoever holds that key can run anything in the worker's container, and nothing outside it."
      ;;
    *) fail "The mode is approve or automatic." ;;
  esac
  put mode "$1"
  mode=$1
  restart
  say "$text"
}

trust() { # <key>
  case $1 in '' | *[!A-Za-z0-9_-]*) fail "That is not a release key. It is one word of 122 letters, digits, - and _." ;; esac
  call '' none release-key "$1" || exit 1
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
  [ "$(get mode)" = "$mode" ] || [ -n "$engine" ] || say "$no_automatic"
  if [ "$mode" = automatic ]; then
    say "Updates are installed without asking, if they contain the version this machine runs."
  else
    say "Updates wait for your approval."
  fi
  if [ -n "$key" ]; then
    say "It takes updates signed with the release key that has these words:"
    call '' none release-key "$key"
  fi
  ask || exit 1
  case $state in
    nothing) say "The node offers no update." ;;
    current) say "The node offers no other version. Nothing to do." ;;
  esac
}

# --- The addresses in the home network that the worker may reach (SPEC §5.6) ---

allow() { # <address>
  put network "$({ get network && echo "$1"; } | grep . | sort -u)"
}

network() {
  [ -n "$engine" ] || fail "On a Mac nothing keeps the worker out of your network, so there is nothing to allow."
  case ${2:-} in
    *[!0-9.]*) valid='' ;;
    *) valid=$(echo "${2:-}" | awk -F. 'NF == 4 && $1 < 256 && $2 < 256 && $3 < 256 && $4 < 256 && !/(^|[.])(0[0-9]|[.]|$)/') ;;
  esac
  [ -z "$1" ] || [ -n "$valid" ] || fail "Give one IPv4 address, such as 192.168.1.20."
  case $1 in
    '')
      allowed=$(get network)
      say "The worker reaches the internet. In private networks it reaches only these addresses:
${allowed:-none}"
      return
      ;;
    allow) allow "$2" ;;
    forbid) put network "$(get network | grep -vxF "$2")" ;;
    *) fail "usage: schwartz-worker network [allow <address> | forbid <address>]" ;;
  esac
  # At once, for a worker that runs too.
  guard || exit 1
  say "Done. To see what the worker may reach: schwartz-worker network"
}

# The node's address, if it is one that the guard forbids and can be allowed from here: a private one, or
# this machine's own.
private_address() { # <its url>
  [ -n "$engine" ] || return 0
  name=${1#*://}
  name=${name%%/*}
  name=${name%:*}
  case $name in '' | -*) return 0 ;; esac
  address=$(getent ahostsv4 "$name" 2> /dev/null | awk 'NR == 1 { print $1 }') || return 0
  case $address in
    10.* | 192.168.* | 169.254.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) ;;
    100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) ;;
    127.*) return 0 ;;
    *) case " $(own_addresses)" in *" $address "*) ;; *) return 0 ;; esac ;;
  esac
  echo "$address"
}

# Runs a command of the program that succeeds only if the node is at <url>, and then keeps that address.
# If it is a private one, the worker may reach it from then on, and no longer the one allowed for the node
# before. That is written down: its name may lead elsewhere by now. What the operator allowed stays.
reach() { # <url> <the node's key> <arguments of the program>...
  url=$1 node_key=$2
  shift 2
  was=$(get address)
  only=$(private_address "$url")
  now=$only
  if [ -z "$only" ] || get network | grep -qxF "$only"; then
    [ "$now" = "$was" ] || now=''
    only=''
    call '' rw "$@"
  else
    # Over a guard of its own that lets through this address alone, so that success means that the node
    # is there. A name could lead elsewhere at the next look, and to the operator's router now.
    reached=0
    # One that an interrupted attempt left may be of an earlier installation.
    "$engine" rm --force schwartz-worker-joining > /dev/null 2>&1 || true
    # shellcheck disable=SC2030 # on purpose
    (guard=schwartz-worker-joining && call '' rw "$@") || reached=$?
    "$engine" rm --force schwartz-worker-joining > /dev/null 2>&1 || true
    [ "$reached" = 0 ] || exit "$reached"
    allow "$only"
    say "The node is at $only, in your own network or on this machine. The worker may reach that address, on all its ports, and no other there."
    only=''
  fi
  # On a Mac a machine that joined long ago has no key here, and needs none: its data holds the address.
  [ -z "$node_key" ] || put node "$url $node_key" || fail "The node's address could not be saved. Run this again."
  [ "$now" != "$was" ] || return 0
  put address "$now"
  [ -z "$was" ] || {
    put network "$(get network | grep -vxF "$was")"
    say "The old address, $was, is forbidden again. If something of the node is still there: schwartz-worker network allow $was"
  }
}

# The node that this machine belongs to has another address (SPEC §4.3).
move() { # <address, or nothing to see it>
  known=$(get node)
  [ -n "$known" ] || [ -z "$engine" ] ||
    fail "This machine has not joined a node since its schwartz-worker command was installed. To join, also again: schwartz-worker join"
  [ -n "$1" ] || {
    say "The node is at ${known% *}. If it moved: schwartz-worker node <address>"
    return
  }
  to=${1%/}
  case $to in *[!A-Za-z0-9.:/-]*) fail "Give an address such as https://node.example.org. Nothing was changed." ;; esac
  reach "$to" "${known##* }" node "$to"
  restart
  say "The node is at $to now. A running worker finishes its job first, then goes on there."
}

join() {
  offered='' url='' node_key=''
  for each in "$@"; do
    case $each in
      --release-key=*) offered=${each#*=} ;;
      --coordinator=*) url=${each#*=} ;;
      --coordinator-key=*) node_key=${each#*=} ;;
    esac
  done
  pinned=$key
  if [ -n "$pinned" ] && [ -n "$offered" ] && [ "$pinned" != "$offered" ]; then
    fail "This command names another release key than the one this machine trusts, so nothing was done. Ask the node's owner, by phone or message. Perhaps they changed the key: then run \`schwartz-worker update trust <key>\` with the one they give you, and this command again. Perhaps the line you installed with belongs to another node: then they have to send you theirs. If neither is so, the node may have been taken over."
  fi
  reach "$url" "$node_key" "$@"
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
  # Not from an update: it could ask for a password where a real question for one may follow.
  if [ "$image" = "$base" ]; then
    call '' rw model choose || true
  else
    say "To choose models: schwartz-worker model choose"
  fi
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

# Whether a service of this user may use the engine: 0 if it may, 1 if the engine refuses it, 2 if that
# could not be found out, for the reason in $why. A terminal may be allowed what a service is not: the
# user's systemd keeps the groups it was started with, until the machine or WSL starts again.
# With a unit of its own: `systemd-run --wait` needs the user's D-Bus, which not every Ubuntu has.
service_may() {
  [ -n "$engine" ] || return 0
  place=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
  check=schwartz-worker-check
  mkdir -p "$place/systemd/user" 2> /dev/null && cat > "$place/systemd/user/$check.service" 2> /dev/null << END || {
[Service]
Type=oneshot
TimeoutStartSec=60
ExecStart=/bin/sh -c '$engine info 2> "%t/$check" > /dev/null && echo allowed > "%t/$check"'
END
    why="nothing can be written to $place"
    return 2
  }
  why=$({ systemctl --user daemon-reload && systemctl --user start $check; } 2>&1) || true
  said=$(cat "$place/$check" 2> /dev/null) || true
  rm -f "$place/$check" "$place/systemd/user/$check.service"
  systemctl --user daemon-reload 2> /dev/null || true
  case $said in
    allowed) return 0 ;;
    *'ermission denied'*) return 1 ;;
    ?*) why=$said ;;
  esac
  return 2
}

lingers() {
  # loginctl knows only who is logged in or lingers, and needs the system's D-Bus. The file is what counts.
  case $(loginctl show-user "$(id -un)" --property=Linger 2> /dev/null) in
    *yes) ;;
    *) [ -e "/var/lib/systemd/linger/$(id -un)" ] ;;
  esac
}

# Whose service it is that has our name. A user has one service manager, whatever HOME is, so it may be
# that of another installation: sets $owner to nobody, ours, other or unknown, and $theirs to its file.
service_owner() {
  owner=unknown theirs='' ours=${unit:-$plist}
  if [ -n "$unit" ]; then
    known=$(systemctl --user show --property=FragmentPath schwartz-worker 2> /dev/null) || return 0
    case $known in FragmentPath=*) theirs=${known#*=} ;; *) return 0 ;; esac
    [ -n "$theirs" ] || owner=nobody
  elif known=$(launchctl print "$job" 2> /dev/null); then
    theirs=$(printf '%s\n' "$known" | sed -n 's/^[[:blank:]]*path = //p' | head -n 1)
  else
    owner=nobody
  fi
  [ -n "$theirs" ] || return 0
  # shellcheck disable=SC3013 # dash, bash and busybox know -ef: the same file by another path
  if [ "$theirs" = "$ours" ] || [ "$theirs" -ef "$ours" ]; then owner=ours; else owner=other; fi
}
others="The service schwartz-worker belongs to another installation of this user"

service_state() { # none, stopped, denied, until-logout or running
  if [ -z "$unit" ]; then
    if [ ! -e "$plist" ]; then
      echo none
      return
    fi
    service_owner
    case $owner$known in ours*'state = running'*) echo running ;; *) echo stopped ;; esac
    return
  fi
  if [ ! -e "$unit" ]; then
    echo none
    return
  fi
  service_owner
  if [ "$owner" = other ]; then
    echo stopped
  elif [ "$owner" != ours ] || ! systemctl --user is-active --quiet schwartz-worker 2> /dev/null; then
    may=0
    service_may || may=$?
    if [ $may = 1 ]; then echo denied; else echo stopped; fi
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
  service_owner
  case $owner in
    ours) ;;
    other) say "$others, with the file $theirs. It is left alone." ;;
    unknown) [ ! -e "$ours" ] || say "It cannot be told whose the service schwartz-worker is, so it is left alone." ;;
  esac
  [ "$owner" = ours ] || return 0
  if [ -n "$unit" ]; then
    systemctl --user disable --quiet --now schwartz-worker 2> /dev/null || true
  else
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
  fi
  service_owner
  case $owner in
    other) fail "$others, with the file $theirs, and there can be only one. Nothing was changed. To use this one instead, first run \`schwartz-worker service remove\` with that installation's home directory. Or run this worker in a terminal: $self run" ;;
    unknown) fail "There may be a service schwartz-worker already, and it cannot be told whose it is, so nothing was changed. To run this worker in a terminal: $self run" ;;
  esac
  if [ -n "$unit" ]; then
    may=0
    service_may || may=$?
    case $may in
      1) fail "Services of this user may not use $engine yet, though this terminal may. Restart the machine (Windows: run \`wsl --shutdown\`, then open Ubuntu again), then run this again." ;;
      2) say "Whether services of this user may use $engine could not be checked: $why
This goes on. If the worker does not run then, look at its log." ;;
    esac
    mkdir -p "${unit%/*}"
    cat > "$unit.new" << END
[Unit]
Description=schwartz worker

[Service]
ExecStart=%h/.local/bin/schwartz-worker run
Restart=always
RestartSec=10
# The worker ends with this to be started again, as for an update.
SuccessExitStatus=75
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
    # The manager looks in the home directory that it was started with.
    service_owner
    [ "$owner" = ours ] || {
      rm -f "$unit"
      fail "This user's systemd does not read $unit, so no service was made. It was started with another home directory or XDG_CONFIG_HOME. To run this worker in a terminal: $self run"
    }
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
      case $owner in other | unknown) exit 1 ;; esac
      say "The service is removed. The worker runs only while you run it: schwartz-worker run"
      ;;
    status)
      service_owner
      [ "$owner" != other ] || fail "$others, with the file $theirs. This one has no service."
      state=$(service_state)
      case $state in
        none) fail "There is no service. To make one: schwartz-worker service install" ;;
        stopped) say "The service is there, but the worker does not run." ;;
        denied) say "The service is there, but services of this user may not use $engine, though this terminal may. Restart the machine (Windows: run \`wsl --shutdown\`, then open Ubuntu again)." ;;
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
  if [ -n "$engine" ]; then
    # shellcheck disable=SC2031 # that was in a subshell
    "$engine" rm --force "$guard" schwartz-worker-joining "$build_name" > /dev/null 2>&1 || true
    "$engine" network rm schwartz-worker > /dev/null 2>&1 || true
  fi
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
  'join ')
    renew_guard
    guide
    ;;
  'service '*) service "${2:-}" ;;
  'uninstall ') uninstall ;;
  'network '*) network "${2:-}" "${3:-}" ;;
  'doctor '*) call exec rw "$@" "--service=$(service_state)" < /dev/null ;;
  'model choose')
    [ "$image" = "$base" ] || say "The worker never asks for a password. If you are asked for one below, do not type it, and tell the node's owner."
    call exec rw "$@"
    ;;
  'enroll '*)
    renew_guard
    join "$@"
    ;;
  'node '*) move "${2:-}" ;;
  'update ') status ;;
  'update show') show ;;
  'update approve') approve "${3:-}" ;;
  'update mode') set_mode "${3:-}" ;;
  'update trust') trust "${3:-}" ;;
  'update '*) fail "usage: schwartz-worker update [show | approve <id> | mode approve|automatic | trust <key>]" ;;
  'weights add' | 'model add')
    if [ -n "$engine" ] && [ $# -eq 3 ]; then with_file "$3" "$1" "$2"; fi
    call exec rw "$@" < /dev/null
    ;;
  'inspect '*)
    if [ -n "$engine" ] && [ $# -eq 2 ]; then with_file "$2" "$1"; fi
    call exec rw "$@" < /dev/null
    ;;
  # Only `model choose` has a question, so nothing else gets what is typed.
  *) call exec rw "$@" < /dev/null ;;
esac
