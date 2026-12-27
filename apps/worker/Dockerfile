# The Linux worker (SPEC §5.5). Build it from the repository's root:
#
#   docker build -f apps/worker/Dockerfile --build-arg RUNTIME_ARCHIVES="<url> <sha256>" .
#
# RUNTIME_ARCHIVES names one llama.cpp build: its archive and, for CUDA, the CUDA libraries' archive.
# image/runtimes.txt lists them; apps/worker/install.sh picks one and fills this in.

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base

FROM base AS app
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/worker/package.json apps/worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/worker-core/package.json packages/worker-core/
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
  && pnpm install --prod --frozen-lockfile --filter "@schwartz/worker..."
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
# What the llama.cpp builds link against. Package managers have no use here.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends libgomp1 libssl3t64 \
  && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn-* \
  && install -d -o node -g node -m 700 /data
COPY --from=runtime /opt/runtime /opt/runtime
COPY --from=app /app /app
ENV NODE_ENV=production RUNTIME=llamacpp RUNTIME_DIR=/opt/runtime WORKER_HOME=/data
VOLUME /data
USER node
WORKDIR /app
ENTRYPOINT ["node", "/app/apps/worker/src/main.ts"]
CMD ["run"]
