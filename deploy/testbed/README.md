# Test bed (one cloud host, synthetic data only)

Runs the whole stack on one Ubuntu 24.04 host (AWS Lightsail, 4 vCPU / 16 GB, ap-south-1) so a real
laptop and a real phone can take an exam from any network. Never use it for real candidates.

| Part | Where |
| --- | --- |
| Control plane + console | systemd `invigil-server` (Node 22, `server/.env`, loopback 8080/8081) |
| PostgreSQL 16, Redis, LiveKit egress | `docker compose -f /opt/invigil/compose.yml` |
| LiveKit server 1.13.11 | systemd `invigil-livekit` (signal behind nginx at `lk.<host>`, ICE TCP 7881, UDP 7882) |
| Staff sign-in | Dex in docker (`invigil-dex`) at `https://<host>/dex`, one static staff account |
| AI worker | image `invigil/ai-worker`, one container per exam |
| TLS | nginx + Let's Encrypt for `<host>` and `lk.<host>` |

`<host>` is an `sslip.io` name for the instance's public address (for example `1-2-3-4.sslip.io`),
so no DNS is needed. Do not commit the address.

## Create

1. Lightsail instance `ubuntu_24_04`, bundle `xlarge_3_1`, tags `Project=phone-proctor-test`; open
   TCP 22, 80, 443, 7881 and UDP 7882. Bootstrap: Docker, Node 22, nginx, certbot, python3-venv.
2. `sudo bash deploy/testbed/setup.sh <host> phase0/hardening`
3. Staff sign-in: write `/opt/invigil/dex.yaml` (issuer `https://<host>/dex`, static client `invigil`
   with redirect `https://<host>/api/v1/auth/callback`, one static password user; the file must be
   readable by the Dex container's user), run `ghcr.io/dexidp/dex:v2.41.1` with `--network host`,
   add `location /dex/ { proxy_pass http://127.0.0.1:5556; }` to the nginx site, set `OIDC_ISSUER`,
   `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URL` in `server/.env`, then with the server
   stopped: `node --env-file=.env --import tsx src/provision.ts --org-name ... --org-slug ... --email
   ... --subject <dex sub> --name ... --roles exam_admin,lead_invigilator,invigilator,reviewer`.
   Dex's `sub` for a static user is base64url (no padding) of the protobuf `{1: userID, 2: "local"}`.
4. AI worker: `docker build -f deploy/docker/ai-worker.Dockerfile -t invigil/ai-worker .`, then per
   exam `docker run -d --network host -e PROCTOR_API_URL=http://127.0.0.1:8080 -e
   WORKER_SERVICE_TOKEN=... invigil/ai-worker --exam <exam id>`.

## Cost and teardown

Lightsail bills while the instance exists, even stopped. An EventBridge Scheduler one-time schedule
(`aws-sdk:lightsail:deleteInstance`, role limited to instances tagged `Project=phone-proctor-test`)
deletes it on its `DeleteBy` date. Delete it earlier with
`aws lightsail delete-instance --instance-name <name> --region ap-south-1`.
