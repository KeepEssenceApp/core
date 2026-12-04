# The core on Node (V2) as one image: the server, and the commands that work on its data (backup, restore, import).
# Built on the server from a checkout of the repository; the build context is the repository root:
#
#   docker compose -f deploy/docker-compose.yml build core         (what deploy/README.md does)
#   docker build -f deploy/Dockerfile -t keepessence-core:TAG .    (the same by hand)
#
# The Node version is pinned to 26.14.0: the one the server runs, and one `npm run test:node` passes on (it passes
# on 26.7.0, the development machine's, as well). The database driver is Node's own `node:sqlite`; before moving to
# another version, run `npm run test:node` on it (README.md, "在 Node 上运行"). The tag exists for linux/arm64 and
# linux/amd64.
ARG NODE_IMAGE=node:26.14.0-bookworm-slim

# 1. Everything needed to build and to run the tests. `--target build` gives an image `npm run test:node` runs in.
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY . .
RUN npm run build:node

# 2. The packages the bundle loads at run time (scripts/build-node.mjs keeps packages external), without the rest.
FROM ${NODE_IMAGE} AS packages
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force

# 3. What runs. No compiler, no test tools, no source; no data and no files: those are mounted (docker-compose.yml).
FROM ${NODE_IMAGE}
WORKDIR /app
COPY --from=packages /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
COPY migrations ./migrations

# Inside a container the server has to listen on the container's own address to be reachable at all; which
# address of the host that is published on is the compose file's business (127.0.0.1 only).
ENV HOST=0.0.0.0 \
    PORT=8801 \
    DATA_DIR=/data \
    MIGRATIONS_DIR=/app/migrations
# What GET /admin/overview reports as the version: the commit the image was built from.
ARG CORE_VERSION=
ENV CORE_VERSION=${CORE_VERSION}

# Not root. `node` is uid 1000 in the official image; the compose file runs the container as the uid that owns
# the mounted directories instead (`user:`), which needs no entry in /etc/passwd.
USER node
EXPOSE 8801

# Healthy when the application answers its public description. The request says it came over HTTPS the way the
# tunnel does; that is believed only with TRUSTED_PROXY=1. A container with neither TRUSTED_PROXY=1 nor
# ALLOW_HTTP=1 redirects every request to https and cannot serve anyone: it reports unhealthy, which is right.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8801) + '/v1/meta', { headers: { 'x-forwarded-proto': 'https' }, redirect: 'manual' }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))"]

CMD ["node", "--enable-source-maps", "dist/server.mjs"]
