#!/bin/sh
# Installs the worker for this user, from a checkout of this repository: docs/JOIN.md.
#
#   sh apps/worker/install.sh [variant]
#
# Linux: builds a container image. macOS: downloads a llama.cpp build and uses this checkout, which
# must stay where it is. Either way it ends with a `schwartz-worker` command in ~/.local/bin.
# The variants are in image/runtimes.txt; without one, this picks the right one. Safe to run again:
# that is how to update. The worker's data is left alone.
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

write_command() {
  mkdir -p "$bin"
  cat > "$bin/schwartz-worker.tmp"
  chmod 755 "$bin/schwartz-worker.tmp"
  mv "$bin/schwartz-worker.tmp" "$bin/schwartz-worker"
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
  $engine build --file "$root/apps/worker/Dockerfile" --build-arg "RUNTIME_ARCHIVES=$list" \
    --tag schwartz-worker "$root"

  # No terminal is attached, so that JSON on stdout and messages on stderr stay apart. The worker
  # writes only to its volume.
  write_command << END
#!/bin/sh
# The schwartz worker ($variant), written by apps/worker/install.sh. Its data is in the volume
# schwartz-worker. It sees no file of yours, but for one named to the three commands that take a
# file: that one is mounted under /host, read-only.
set -eu
file=''
case "\${1:-} \${2:-}" in
  'weights add' | 'model add') [ \$# -eq 3 ] && file=\$3 ;;
  'inspect '*) [ \$# -eq 2 ] && file=\$2 ;;
esac
if [ -n "\$file" ]; then
  [ -e "\$file" ] || { echo "There is no \$file here." >&2; exit 1; }
  dir=\$(CDPATH='' cd -- "\$(dirname -- "\$file")" && pwd)
  name=\$(basename -- "\$file")
  case \$dir\$name in
    *[,\"]*) echo "Rename the file first: its path has a comma or a quote." >&2; exit 1 ;;
  esac
  command=\$1
  [ \$# -eq 3 ] && command="\$1 \$2"
  # A split model is named by its first file; the others go with it.
  part=\${name%-00001-of-[0-9][0-9][0-9][0-9][0-9].gguf}
  set --
  if [ "\$part" = "\$name" ]; then
    set -- --mount "type=bind,src=\$dir/\$name,dst=/host/\$name,readonly"
  else
    for each in "\$dir/\$part"-[0-9][0-9][0-9][0-9][0-9]"\${name#"\$part"-00001}"; do
      set -- "\$@" --mount "type=bind,src=\$each,dst=/host/\${each##*/},readonly"
    done
  fi
  # label=disable: without it, SELinux hides the mounted file from the container.
  # shellcheck disable=SC2086 # the command is one or two plain words
  exec $engine run --rm --init "\$@" \\
    --volume schwartz-worker:/data --read-only --tmpfs /tmp --network none \\
    --cap-drop ALL --security-opt no-new-privileges --security-opt label=disable --log-driver none \\
    schwartz-worker \$command "/host/\$name"
fi
exec $engine run --rm --init --interactive $gpus --env ALLOW_HTTP \\
  --volume schwartz-worker:/data --read-only --tmpfs /tmp \\
  --cap-drop ALL --security-opt no-new-privileges --log-driver none \\
  schwartz-worker "\$@"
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
    pnpm=$("$node" -p 'require("./package.json").packageManager')
    CI=true npm exec --yes --package="$pnpm" -- pnpm install --prod --frozen-lockfile --filter '@schwartz/worker...'
  )
  write_command << END
#!/bin/sh
# The schwartz worker, written by apps/worker/install.sh.
export RUNTIME=llamacpp
export RUNTIME_DIR='$runtime'
export WORKER_HOME="\${WORKER_HOME:-$data/home}"
exec '$node' '$root/apps/worker/src/main.ts' "\$@"
END
}

variant=${1:-}
case $(uname -s) in
  Linux) install_linux ;;
  Darwin) install_macos ;;
  *) fail "The worker runs on Linux, macOS and, on Windows, under WSL2." ;;
esac

echo >&2
echo "Installed $bin/schwartz-worker." >&2
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH, then open a new terminal." >&2 ;;
esac
echo "Check this machine with: schwartz-worker doctor" >&2
