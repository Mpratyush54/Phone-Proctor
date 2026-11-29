# Phone-Proctor code runner: sandboxed execution of candidates' code and SQL (runner/).
#
# Build (repository root):  docker build -f deploy/docker/runner.Dockerfile -t phone-proctor-runner .
# Run (internal network only, never published to the internet):
#   docker run -d --name runner --privileged --cgroupns=private \
#     --tmpfs /run/runner:rw,exec,size=1g,mode=0711 --read-only --tmpfs /tmp:rw,size=64m \
#     -e RUNNER_SECRET=<32+ random characters, same as the control plane> \
#     --network <internal-network> phone-proctor-runner
#
# Why privileged: nsjail creates user, mount, PID, network and cgroup namespaces and cgroup v2
# children for every run, which needs CAP_SYS_ADMIN and a writable cgroup tree inside the container.
# The container is the outer box; each run is jailed again by nsjail (no network, read-only root,
# nobody, cgroup memory/pids/CPU limits, rlimits, seccomp, wall clock). Run it on hosts that run
# nothing else sensitive (a dedicated node pool / VM), on a network that only the control plane can
# reach. See docs/code-runner.md.

# ---- nsjail, built from a pinned release
FROM debian:bookworm-slim AS nsjail
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git make g++ pkg-config flex bison libprotobuf-dev protobuf-compiler libnl-route-3-dev \
  && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch 3.4 https://github.com/google/nsjail.git /src/nsjail \
  && make -C /src/nsjail -j"$(nproc)" \
  && install -m 0755 /src/nsjail/nsjail /usr/local/bin/nsjail

# ---- runtime: toolchains for Python 3, C, C++17, Java 17, JavaScript (Node.js), PostgreSQL 15, SQLite
FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tini util-linux \
      libprotobuf32 libnl-route-3-200 \
      python3 gcc g++ libc6-dev openjdk-17-jdk-headless nodejs npm \
      postgresql-15 postgresql-client-15 sqlite3 \
  && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man
COPY --from=nsjail /usr/local/bin/nsjail /usr/local/bin/nsjail

# Template PostgreSQL cluster copied for every SQL run: `owner` (superuser, loads the question's
# schema and data), `candidate` (runs the candidate's SQL: no superuser, no CREATEDB/CREATEROLE, only
# CONNECT on `exam` and USAGE on its public schema; no CREATE anywhere, so no extensions, functions or
# temp tables; not in pg_read_server_files / pg_write_server_files, so no COPY to or from files).
RUN mkdir -p /opt/pg-template && chown 65534:65534 /opt/pg-template \
  && setpriv --reuid=65534 --regid=65534 --clear-groups /usr/lib/postgresql/15/bin/initdb -D /opt/pg-template -U owner --auth=trust -E UTF8 --locale=C.UTF-8 --no-sync \
  && setpriv --reuid=65534 --regid=65534 --clear-groups /usr/lib/postgresql/15/bin/pg_ctl -D /opt/pg-template -o "-c listen_addresses= -k /tmp" -w start \
  && setpriv --reuid=65534 --regid=65534 --clear-groups psql -X -h /tmp -U owner -d postgres -v ON_ERROR_STOP=1 \
       -c "CREATE ROLE candidate LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3" \
       -c "CREATE DATABASE exam OWNER owner" \
       -c "REVOKE ALL ON DATABASE exam, postgres, template1 FROM PUBLIC" \
       -c "GRANT CONNECT ON DATABASE exam TO candidate" \
       -c "ALTER ROLE candidate SET statement_timeout = '10s'" \
       -c "ALTER ROLE candidate SET temp_file_limit = '16MB'" \
       -c "ALTER ROLE candidate SET idle_in_transaction_session_timeout = '30s'" \
  && setpriv --reuid=65534 --regid=65534 --clear-groups psql -X -h /tmp -U owner -d exam -v ON_ERROR_STOP=1 \
       -c "REVOKE ALL ON SCHEMA public FROM PUBLIC" \
       -c "GRANT USAGE ON SCHEMA public TO candidate" \
       -c "DROP EXTENSION IF EXISTS plpgsql" \
  && setpriv --reuid=65534 --regid=65534 --clear-groups /usr/lib/postgresql/15/bin/pg_ctl -D /opt/pg-template -w stop

WORKDIR /opt/runner
COPY runner/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY runner/src ./src
COPY deploy/docker/runner-entrypoint.sh /usr/local/bin/runner-entrypoint
RUN chmod 0755 /usr/local/bin/runner-entrypoint

ENV NODE_ENV=production RUNNER_PORT=8090 RUNNER_WORK=/run/runner NSJAIL=/usr/local/bin/nsjail \
    PG_BIN=/usr/lib/postgresql/15/bin PG_TEMPLATE=/opt/pg-template
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8090/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/runner-entrypoint"]
CMD ["node", "/opt/runner/src/server.mjs"]
