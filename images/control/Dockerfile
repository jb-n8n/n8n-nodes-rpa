# Two images from one code base: RPA Queue (target queue: the work queues for browser and Windows bots) and RPA Control
# (target control, the default: the Windows machines). Both hold the service (src/, its migrations), its dependencies (pg;
# openid-client for the console's sign-in) installed from package-lock.json, and the entrypoint; they share every layer
# up to their final stage, which puts the same files under the image's own folder (/opt/rpa-queue or /opt/rpa-control)
# and writes the role file there (src/role.mjs reads it): queue or control, root-owned and read-only to the service's
# user, so no setting can turn one image into the other.
#   docker build --target queue -t rpa-queue images/control
#   docker build -t rpa-control images/control          (--target control)
# Each runs as the base image's non-root user `node` and writes only /tmp (and `init`, the volumes mounted under
# /var/lib/rpa-queue or /var/lib/rpa-control), so the root file system can be read-only. The protocol fixtures, the
# reference machine and the tests are not in the images (.dockerignore; nothing below copies them).
# npm ci checks every package against the lockfile's integrity hashes, so the container downloads nothing at start.
# Build context: this directory (images/control). Compose and Kubernetes run these same images; a database is not in them.
# Base image pinned by digest (the tag is kept for readability); Dependabot proposes digest updates. The service needs
# Node 22.20 or later (package.json engines): the first Node 22 whose OpenSSL (3.5) has the hybrid post-quantum key
# exchange of TLS 1.3 (X25519MLKEM768); the image test checks it in the built image.

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build

WORKDIR /build
COPY --chmod=0644 package.json package-lock.json ./
# --ignore-scripts: nothing needs to run at install. Root owns the install and the code, so they are read-only to `node`.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# COPY --chmod would give the directories it creates the files' mode (0644, not traversable): directories are
# made 0755 afterwards, files stay 0644.
COPY --chmod=0644 src ./src
COPY --chmod=0644 migrations ./migrations
# The five protocol modules the service imports (built-ins and each other only). The fixtures and the reference machine
# (protocol/fixtures, protocol/fake-machine.mjs) are tests' and stay out.
COPY --chmod=0644 protocol/errors.mjs protocol/limits.mjs protocol/messages.mjs protocol/resumable.mjs protocol/ws.mjs ./protocol/
COPY --chmod=0644 healthcheck.mjs ./healthcheck.mjs
COPY --chmod=0755 entrypoint.sh ./entrypoint.sh
RUN find src migrations protocol -type d -exec chmod 0755 {} +

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime

# The service listener: port 8080 unless the SERVICE_LISTEN setting says otherwise. The admin listener is on
# 127.0.0.1:8081 unless ADMIN_LISTEN says otherwise, and is not exposed here.
EXPOSE 8080

# /tmp is the only place anything is written (the health token file among it). Declared a volume so that a read-only root file system still has a
# writable /tmp (as the rpa-browser image does): on ECS a bind mount at a VOLUME path gets the image's owner and mode.
# Root-owned 1777, like a normal /tmp. Kubernetes ignores VOLUME; the chart mounts an emptyDir there.
RUN chown root:root /tmp && chmod 1777 /tmp
VOLUME ["/tmp"]

# RPA Queue. COPY --from keeps the build stage's modes and gives every file to root. The role file: 0444, root's.
# The three folders `entrypoint.sh init` writes (src/init.mjs), owned by `node` so that an empty named volume mounted on
# one is writable by the non-root process (Docker gives a new named volume the folder's owner and mode): tls (the server
# certificate and its key, read by the service only: 0700), database (the database password, also read by the
# PostgreSQL container's own user: 0755) and ca (the CA certificate n8n trusts: 0755). Without a volume they stay empty,
# read-only with the root file system. Not declared as volumes: `serve` needs none of them.
FROM runtime AS queue
COPY --from=build /build /opt/rpa-queue
RUN printf 'queue\n' > /opt/rpa-queue/role && chmod 0444 /opt/rpa-queue/role
RUN mkdir -p /var/lib/rpa-queue/tls /var/lib/rpa-queue/database /var/lib/rpa-queue/ca \
  && chown node:node /var/lib/rpa-queue/tls /var/lib/rpa-queue/database /var/lib/rpa-queue/ca \
  && chmod 0700 /var/lib/rpa-queue/tls && chmod 0755 /var/lib/rpa-queue /var/lib/rpa-queue/database /var/lib/rpa-queue/ca
# Healthy when /healthz on the service listener answers 200 to the health token: the process runs and has a database
# connection. The service writes the token at every start to /tmp/rpa-queue/health-token (0600, in a folder 0700 of
# `node`), before its listeners take connections; healthcheck.mjs reads it and exits 1 at once while it is not there.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 CMD ["node", "/opt/rpa-queue/healthcheck.mjs"]
USER node
WORKDIR /tmp
ENTRYPOINT ["/opt/rpa-queue/entrypoint.sh"]
CMD ["serve"]

# RPA Control, the same way under its own names. The last stage, so a build without --target builds it.
FROM runtime AS control
COPY --from=build /build /opt/rpa-control
RUN printf 'control\n' > /opt/rpa-control/role && chmod 0444 /opt/rpa-control/role
RUN mkdir -p /var/lib/rpa-control/tls /var/lib/rpa-control/database /var/lib/rpa-control/ca \
  && chown node:node /var/lib/rpa-control/tls /var/lib/rpa-control/database /var/lib/rpa-control/ca \
  && chmod 0700 /var/lib/rpa-control/tls && chmod 0755 /var/lib/rpa-control /var/lib/rpa-control/database /var/lib/rpa-control/ca
# The same health check, with the token of /tmp/rpa-control/health-token.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 CMD ["node", "/opt/rpa-control/healthcheck.mjs"]
USER node
WORKDIR /tmp
ENTRYPOINT ["/opt/rpa-control/entrypoint.sh"]
CMD ["serve"]
