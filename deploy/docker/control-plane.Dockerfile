# syntax=docker/dockerfile:1.7
# Phone-Proctor control plane: the Node server (API, agent gateway, worker) plus the built admin
# console it serves. Build from the repository root:
#
#   docker build -f deploy/docker/control-plane.Dockerfile --build-arg VERSION=$(cat VERSION) -t phone-proctor/control-plane .
#
# Runs `node dist/runtime.js` as the unprivileged `node` user. Configuration comes only from the
# environment (an env file in deploy/compose/docker-compose.prod.yml); nothing secret is baked in.
# Migrations are applied by the process that takes the database lock at start, or explicitly with
#   docker run --rm --env-file control-plane.env <image> node dist/db/migrate.js
# (the control plane must be stopped first). See docs/releasing.md.

ARG NODE_VERSION=22

# ---- admin console (React + Vite) -> server/public -------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS admin-build
WORKDIR /src
# admin/package.json depends on the workspace root ("file:.."), so the root manifest comes too.
COPY package.json ./
COPY admin/package.json admin/package-lock.json admin/
RUN --mount=type=cache,target=/root/.npm npm --prefix admin ci --no-audit --no-fund
COPY admin/ admin/
RUN mkdir -p server && npm --prefix admin run build && test -f server/public/index.html

# ---- server (TypeScript -> dist) ---------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS server-build
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && test -f dist/runtime.js && test -f dist/db/migrate.js

# ---- production dependencies only ------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS server-deps
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

# ---- runtime -----------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG VERSION=0.0.0-dev
ARG REVISION=unknown
ARG SOURCE=https://github.com/Mpratyush54/Phone-Proctor
LABEL org.opencontainers.image.title="phone-proctor-control-plane" \
      org.opencontainers.image.description="Phone-Proctor control plane (API, agent gateway, worker) and admin console" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${SOURCE}"

ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=8080 \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8081 \
    WORKER_HOST=0.0.0.0 \
    WORKER_PORT=8082 \
    EVIDENCE_DIR=/var/lib/phone-proctor/evidence \
    PHONE_PROCTOR_VERSION=${VERSION}

# Layout mirrors the repository, because the server resolves these relative to dist/:
#   ../public (console), ../migrations, ../consent, ../../contracts/v1.
WORKDIR /app/server
COPY --from=server-deps --chown=root:root /src/server/node_modules ./node_modules
COPY --from=server-build --chown=root:root /src/server/dist ./dist
COPY --from=admin-build --chown=root:root /src/server/public ./public
COPY --chown=root:root server/package.json ./package.json
COPY --chown=root:root server/migrations ./migrations
COPY --chown=root:root server/consent ./consent
COPY --chown=root:root contracts/v1 /app/contracts/v1

# The code is read-only to the service user; only the evidence directory is writable. A new named
# volume mounted there inherits this ownership.
RUN mkdir -p /var/lib/phone-proctor/evidence \
 && chown -R node:node /var/lib/phone-proctor \
 && chmod 0700 /var/lib/phone-proctor/evidence
VOLUME ["/var/lib/phone-proctor/evidence"]

USER node
EXPOSE 8080 8081 8082

# Liveness, as in deploy/compose/docker-compose.ha.yml: 503 once the active instance lost
# PostgreSQL; a waiting hot standby stays 200. Readiness (/health/ready) is for load balancers.
HEALTHCHECK --interval=10s --timeout=3s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||8080)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

STOPSIGNAL SIGTERM
CMD ["node", "dist/runtime.js"]
