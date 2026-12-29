#!/bin/sh
# Installs the worker for this user, from a checkout of this repository: docs/JOIN.md.
#
#   sh apps/worker/install.sh [variant]
#
# Linux: builds a container image. macOS: downloads a llama.cpp build and uses this checkout, which
# must stay where it is. Either way it ends with a `schwartz-worker` command in ~/.local/bin.
# The variants are in image/runtimes.txt; without one, this picks the right one. Safe to run again.
# The worker's data is left alone.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
table="$root/apps/worker/image/runtimes.txt"
bin="$HOME/.local/bin"
data="$HOME/.local/share/schwartz-worker"

fail() {
  echo "$1" >&2
  exit 1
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
    fail "Install Docker or Podman first."
  fi
  $engine info > /dev/null 2>&1 ||
    fail "\`$engine info\` fails. Is $engine running, and may this user use it? (Docker: add yourself to the docker group, then log in again.)"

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
  fi
  case $variant in
    cuda-*) ;;
    *) gpus='' ;;
  esac
  list=$(archives "$variant")
  [ -n "$list" ] || fail "There is no variant $variant in $table."

  echo "Building the worker image ($variant)..." >&2
  # An update must not replace the image of the version before it (SPEC §5.8).
  image="schwartz-worker${SCHWARTZ_UPDATE:+:$(printf %.12s "$SCHWARTZ_UPDATE")}"
  $engine build --file "$root/apps/worker/Dockerfile" --build-arg "RUNTIME_ARCHIVES=$list" \
    --tag "$image" "$root"

  write_command << END
engine='$engine'
gpus='$gpus'
image='$image'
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
  node=$(command -v node) || fail "Install Node.js $wanted first."
  "$node" -e 'const [a, b] = [process.versions.node, process.argv[1]].map((v) => v.split(".").map(Number)); process.exit(a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1]) ? 0 : 1)' "$wanted" ||
    fail "Node.js is $("$node" --version); install $wanted or newer first."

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

asked=${1:-}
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
case $(uname -s) in
  Linux) install_linux ;;
  Darwin) install_macos ;;
  *) fail "The worker runs on Linux, macOS and, on Windows, under WSL2." ;;
esac

[ -z "${SCHWARTZ_COMMAND:-}" ] || exit 0
echo >&2
echo "Installed $bin/schwartz-worker." >&2
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH, then open a new terminal." >&2 ;;
esac
echo "Check this machine with: schwartz-worker doctor" >&2
