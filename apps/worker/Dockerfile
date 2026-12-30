# The Linux worker (SPEC §5.5). Build it from the repository's root:
#
#   docker build -f apps/worker/Dockerfile --build-arg RUNTIME_ARCHIVES="<url> <sha256>" .
#
# RUNTIME_ARCHIVES names one llama.cpp build: its archive and, for CUDA, the CUDA libraries' archive.
# image/runtimes.txt lists them; apps/worker/install.sh picks one and fills this in.
#
# Only an installation by hand builds this. The installed command makes the image of every update from
# this one, in a container, and runs the guard from it (SPEC §5.6, §5.8): pnpm, nftables and /version are
# for that. When an update needs a change in here, raise the number in apps/worker/host.

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
# On every image that the build leaves behind, as every stage inherits it: `update` and `uninstall` find
# those by it (SPEC §5.6, §5.8).
LABEL schwartz-worker=

FROM base AS app
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/worker/package.json apps/worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/worker-core/package.json packages/worker-core/
# pnpm itself comes from a lockfile too, which holds its hash.
COPY apps/worker/image/pnpm /pnpm
RUN test "pnpm@$(node -p 'require("/pnpm/package.json").dependencies.pnpm')" = "$(node -p 'require("./package.json").packageManager')" \
  && npm ci --prefix /pnpm \
  && /pnpm/node_modules/.bin/pnpm install --prod --frozen-lockfile --filter "@schwartz/worker..." \
  && rm -f node_modules/.modules.yaml node_modules/.pnpm-workspace-state*.json
COPY LICENSE NOTICE ./
COPY apps/worker/src apps/worker/src
COPY packages/contracts/src packages/contracts/src
COPY packages/worker-core/src packages/worker-core/src

FROM base AS runtime
ARG RUNTIME_ARCHIVES
COPY apps/worker/image/fetch-runtime.mjs /
# Unquoted on purpose: it is a list.
RUN node /fetch-runtime.mjs /opt/runtime $RUNTIME_ARCHIVES

FROM base
# What the llama.cpp builds link against, and the guard's filter, from Debian as it was on one day. Then out go the package
# managers, which have no use here, and the logs, which differ with every build.
ARG DEBIAN_SNAPSHOT=20261218T000000Z
RUN rm -f /etc/apt/sources.list.d/* \
  && for suite in "debian trixie" "debian-security trixie-security"; do \
       set -- $suite; \
       echo "deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.pgp] http://snapshot.debian.org/archive/$1/$DEBIAN_SNAPSHOT $2 main"; \
     done > /etc/apt/sources.list \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get -o Acquire::Retries=5 install --yes --no-install-recommends libgomp1 libssl3t64 nftables \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/cache/ldconfig/aux-cache /var/log/* \
    /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn-* \
  && install -d -o node -g node -m 700 /data \
  && install -d -o node -g node /version
COPY --from=runtime /opt/runtime /opt/runtime
COPY --from=app /app /app
COPY --from=app /pnpm /pnpm
COPY apps/worker/image/fetch-runtime.mjs apps/worker/image/runtimes.txt /opt/
# COPY_WEIGHTS: a link to a file mounted from the host would outlive the mount.
ENV NODE_ENV=production RUNTIME=llamacpp RUNTIME_DIR=/opt/runtime WORKER_HOME=/data COPY_WEIGHTS=1
USER node
WORKDIR /app
ENTRYPOINT ["node", "/app/apps/worker/src/main.ts"]
CMD ["run"]
