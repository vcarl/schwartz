#!/bin/sh
# Installs the worker for this user, from a checkout of this repository: docs/JOIN.md.
#
#   sh apps/worker/install.sh [--release-key=<key>] [variant]
#
# The key is the one that signs the node's updates. It comes from the owner, with the commit id.
# Linux: builds a container image. macOS: downloads a llama.cpp build and uses this checkout, which
# must stay where it is. Either way it ends with a `schwartz-worker` command in ~/.local/bin.
# The variants are in image/runtimes.txt; without one, this picks the right one. Safe to run again.
# The worker's data is left alone, and so are its pinned key and its other settings.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
table="$root/apps/worker/image/runtimes.txt"
bin="$HOME/.local/bin"
data="$HOME/.local/share/schwartz-worker"

fail() {
  echo "$1" >&2
  exit 1
}

odd=$(grep -vE '^(#.*|base https://[^ ]+|[a-z0-9.-]+ [^ ]+ [0-9a-f]{64})$' "$table") && fail "$table has a line that is none of its own: $odd"

# What the owner's line ends with. A line may arrive cut off, wrapped or changed, so whatever is not
# exactly a key or the name of a build stops here, before anything is done.
key='' asked=''
damaged() {
  fail "Nothing was installed. \"$1\" is neither a complete release key nor the name of a build in image/runtimes.txt. If it came with the owner's line, that is not complete or was changed on the way: it has to be one line that ends with --release-key= and 122 letters, digits, - and _. Copy it again, or ask the node's owner for it, by phone or message. Then paste its last part here, from \"sh apps/worker/install.sh\" on."
}
for each in "$@"; do
  case $each in
    --release-key=*)
      [ -z "$key" ] || damaged "$each"
      key=${each#*=}
      # What every P-256 public key starts with, and may end with.
      case $key in
        *[!A-Za-z0-9_-]*) damaged "$each" ;;
        MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE*[AQgw]) [ ${#key} -eq 122 ] || damaged "$each" ;;
        *) damaged "$each" ;;
      esac
      ;;
    *)
      [ -z "$asked" ] || damaged "$each"
      awk -v v="$each" '$1 !~ /^(#|base$|build$)/ && $1 == v { found = 1 } END { exit !found }' "$table" ||
        damaged "$each"
      asked=$each
      ;;
  esac
done

# Something is missing. The line that brought the operator here made this directory, and would stop at it.
missing() { # <what> <what to type>
  echo "$1

$2

Then go on with:

  sh $(quote "$root/apps/worker/install.sh")${key:+ --release-key=$key}${asked:+ $asked}" >&2
  exit 1
}
# A new group counts for the terminal, and for services of this user, only from the next start on.
RESTART="Then restart the machine (Windows: run \`wsl --shutdown\`, then open Ubuntu again)."

get_docker() {
  if command -v apt-get > /dev/null; then
    missing "Docker is not installed. To install it:" "  sudo apt install docker.io && sudo usermod -aG docker $(id -un)

$RESTART"
  elif command -v dnf > /dev/null; then
    missing "Neither Docker nor Podman is installed. To install Podman:" "  sudo dnf install podman"
  fi
  missing "Neither Docker nor Podman is installed." "How to install Docker: https://docs.docker.com/engine/install/"
}

check_engine() {
  why=$($engine info 2>&1 > /dev/null) && return
  case $why in
    *'ermission denied'*)
      user=$(id -un)
      case " $(id -nG "$user") " in
        *' docker '*) missing "You are in the docker group, but not since this machine started." "$RESTART" ;;
      esac
      missing "You may not use Docker yet. To change that:" "  sudo usermod -aG docker $user

$RESTART"
      ;;
  esac
  [ "$engine" = docker ] ||
    missing "\`$engine info\` fails: $why" "Make that command work first."
  missing "Docker does not answer: $why" "To start it, now and with the machine:

  sudo systemctl enable --now docker

With Docker Desktop, open that instead."
}

# The archives of a variant, as "<url> <sha256> ...".
archives() {
  awk -v v="$1" '$1 == "base" { base = $2 } $1 == v { printf "%s/%s %s ", base, $2, $3 }' "$table"
}

quote() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }

# The settings, of which those that differ between systems come from stdin, then launcher.sh.
write_command() {
  mkdir -p "$(dirname -- "$command")"
  {
    echo '#!/bin/sh'
    echo '# The schwartz worker, written by apps/worker/install.sh.'
    echo "self=$(quote "$bin/schwartz-worker")"
    echo "data=$(quote "$data")"
    echo "root=$(quote "$root")"
    echo "commit='$commit'"
    echo "host='$(cat "$root/apps/worker/host")'"
    echo "update='${SCHWARTZ_UPDATE:-}'"
    echo "repo=$(quote "$repo")"
    echo "variant=$(quote "$asked")"
    # A service manager starts the command with a shorter one, which may lack what an install needs.
    echo "path=$(quote "$PATH")"
    cat - "$root/apps/worker/launcher.sh"
  } > "$command.tmp"
  chmod 755 "$command.tmp"
  mv "$command.tmp" "$command"
}

install_linux() {
  # A command from before SPEC §5.8 runs this for an update. It would put a command made from the update
  # in its own place, which nothing may do any more.
  [ -z "${SCHWARTZ_COMMAND:-}" ] ||
    fail "This version has to be installed by hand. Ask the node's owner, by phone or message, for the line that does it. This machine keeps its identity, settings and models."
  case $(uname -m) in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "This processor ($(uname -m)) is not supported." ;;
  esac
  if command -v docker > /dev/null; then
    engine=docker
    gpus='--gpus all'
  elif command -v podman > /dev/null; then
    engine=podman
    gpus='--device nvidia.com/gpu=all'
  else
    get_docker
  fi
  check_engine
  # One engine holds one worker: images, volume and network have fixed names.
  if [ -z "$here" ] && $engine volume inspect schwartz-worker > /dev/null 2>&1; then
    fail "Nothing was installed: $engine already holds the data of a schwartz worker that was installed from another home directory or by another user. The two would share it, and uninstalling one would delete the other's. If that worker is gone for good, delete its identity and models, and then run this again:

  $engine volume rm schwartz-worker"
  fi
  pin

  if [ -n "$variant" ]; then
    :
  elif command -v nvidia-smi > /dev/null && nvidia-smi > /dev/null 2>&1; then
    if [ "$arch" = x64 ]; then
      variant=cuda-12.8-x64
    else
      variant=cpu-arm64
      echo "There is no CUDA build for this processor yet: installing the CPU build." >&2
    fi
  else
    variant="cpu-$arch"
    echo "\`nvidia-smi\` finds no NVIDIA GPU here: installing the build that runs without one." >&2
  fi
  case $variant in
    cuda-*) ;;
    *) gpus='' ;;
  esac
  list=$(archives "$variant")
  [ -n "$list" ] || fail "There is no variant $variant in $table."

  echo "Building the worker image ($variant)..." >&2
  image=schwartz-worker
  $engine build --file "$root/apps/worker/Dockerfile" --build-arg "RUNTIME_ARCHIVES=$list" \
    --tag "$image" "$root"
  # shellcheck disable=SC2086 # it is a list
  [ -z "$gpus" ] || why=$($engine run --rm $gpus --entrypoint true "$image" 2>&1) ||
    missing "$engine cannot give a container your GPU: $why" "Install the package nvidia-container-toolkit as this page says, up to and with its part about configuring $engine:

  https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html

This then has to work: $engine run --rm $gpus ubuntu nvidia-smi"

  # What a guard is made of, so that one from before this installation is known (SPEC §5.6).
  made=$($engine image inspect --format '{{.Id}}' "$image")-$(cksum < "$root/apps/worker/launcher.sh" | tr ' ' -)
  write_command << END
engine='$engine'
made='$made'
gpus='$gpus'
image='$image'
variant='$variant'
node=''
END
}

install_macos() {
  [ "$(uname -m)" = arm64 ] || fail "The worker needs a Mac with Apple silicon."
  os=$(sw_vers -productVersion)
  # The oldest macOS the llama.cpp build in runtimes.txt runs on.
  printf '13.3\n%s\n' "$os" | sort -t. -k1,1n -k2,2n -c 2> /dev/null ||
    fail "The worker needs macOS 13.3 or newer; this is $os."
  wanted=$(cat "$root/.node-version")
  newer="  brew install node

Or get it from https://nodejs.org"
  node=$(command -v node) || missing "Node.js is not installed. The worker needs $wanted or newer:" "$newer"
  "$node" -e 'const [a, b] = [process.versions.node, process.argv[1]].map((v) => v.split(".").map(Number)); process.exit(a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1]) ? 0 : 1)' "$wanted" ||
    missing "Node.js is $("$node" --version). The worker needs $wanted or newer:" "$newer"

  variant=${variant:-macos-arm64}
  list=$(archives "$variant")
  [ -n "$list" ] || fail "There is no variant $variant in $table."
  # Named after the archive's digest, so that an update gets a directory of its own.
  runtime="$data/runtimes/$(echo "$list" | cut -d' ' -f2 | cut -c1-12)"
  # shellcheck disable=SC2086 # it is a list
  [ -d "$runtime" ] || "$node" "$root/apps/worker/image/fetch-runtime.mjs" "$runtime" $list

  (
    cd "$root"
    # pnpm itself comes from a lockfile, which holds its hash.
    npm ci --prefix apps/worker/image/pnpm
    CI=true apps/worker/image/pnpm/node_modules/.bin/pnpm install --prod --frozen-lockfile --filter '@schwartz/worker...'
  )
  write_command << END
engine=''
gpus=''
image=''
node=$(quote "$node")
export RUNTIME=llamacpp
export RUNTIME_DIR=$(quote "$runtime")
export WORKER_HOME="\${WORKER_HOME:-\$data/home}"
END
}

# The key that signs the node's updates comes in the owner's line, beside the commit id (SPEC §4.16).
# Never over an existing pin, and never by an update.
pin() {
  [ -z "${SCHWARTZ_COMMAND:-}" ] && [ -n "$key" ] || return 0
  mkdir -p "$data/update"
  # In one step that never replaces.
  printf '%s\n' "$key" > "$data/update/key.new"
  ln "$data/update/key.new" "$data/update/key" 2> /dev/null || true
  rm -f "$data/update/key.new"
  pinned=$(cat "$data/update/key")
  [ "$pinned" = "$key" ] || other_key=$key
}

variant=$asked
# When the version before installs this one as an update, it sets these (SPEC §5.8).
command=${SCHWARTZ_COMMAND:-$bin/schwartz-worker}
commit=${SCHWARTZ_COMMIT:-}
repo=${SCHWARTZ_REPO:-}
if [ -z "$commit" ] && [ -e "$root/.git" ] && command -v git > /dev/null; then
  repo=$(cd "$root" && cd "$(git rev-parse --git-common-dir)" && pwd) || repo=''
  # A checkout with changes of its own is no commit.
  if [ -n "$repo" ] && [ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ]; then
    commit=$(git -C "$root" rev-parse HEAD)
  fi
fi
again=''
[ ! -e "$bin/schwartz-worker" ] || again=yes
# Whether this home directory knows a worker already.
here=$again
[ ! -d "$data/update" ] || here=yes
other_key=''
case $(uname -s) in
  Linux) install_linux ;;
  Darwin)
    pin
    install_macos
    ;;
  *) fail "The worker runs on Linux, macOS and, on Windows, under WSL2." ;;
esac

[ -z "${SCHWARTZ_COMMAND:-}" ] || exit 0
# An update that ran until now gives way to what was just installed, and so does all that was noted about
# updates: a bad version may be the reason for this installation (SPEC §5.8). The pinned key, the mode and
# the allowed addresses are the operator's. "trial" stays too, as data may still have to be put back.
rm -f "$data/update/version"
for each in newest held failed approved shown; do rm -f "$data/update/"*"/$each"; done
echo >&2
echo "Installed $bin/schwartz-worker." >&2
if [ -n "$other_key" ]; then
  echo "
STOP. This machine already trusts a release key, and it is not the one in the owner's line. One of the two is wrong, unless the node's owner changed their key.

  It trusts:  $(cat "$data/update/key")
  The line:   $other_key

Do not join, start the worker or approve an update before the owner has told you, by phone or message, which one is theirs. Whoever holds the other could choose what this machine runs. This machine still trusts the one it had. What to do then is in docs/JOIN-REFERENCE.md, under Updates, \"Another key\"." >&2
  exit 1
fi
if [ ! -e "$data/update/key" ]; then
  echo "
The line held no key for updates. If the owner's line goes on after install.sh, it was cut off: run its last part again. If it does not, \`join\` will show twelve words. Compare them with the owner, by phone or message." >&2
fi
name=schwartz-worker
case ":$PATH:" in
  *":$bin:"*) ;;
  *)
    name="$bin/schwartz-worker"
    case ${SHELL:-} in
      */fish) add='fish_add_path ~/.local/bin' ;;
      */zsh) add="echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc && exec zsh" ;;
      *) add="echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc && exec bash" ;;
    esac
    echo "To be able to type \`schwartz-worker\` alone: $add" >&2
    ;;
esac
if [ -n "$again" ]; then
  echo "To run this version: $name service install" >&2
else
  echo "Next: $name join" >&2
fi
