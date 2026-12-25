# Deploy and operations

The testing environment, how to reach it, and how to change it. **This is a testing environment, not
production** — `projectbali.my.id` is where things are tried out. Production does not exist yet.

The reasoning behind these choices (why one VPS, why nginx instead of Caddy, when to move the database to a
managed service) is in `docs/ARCHITECTURE.md` §8 and `docs/DECISIONS.md`. This file is the *how*.

---

## 1. Reaching the server

```bash
ssh vps
```

**SSH is reachable only through Tailscale, on port 28422, with a key (since 2026-12-26).** Port 22 is closed, and
password and `root` logins over SSH are off. `ssh ubuntu@43.133.155.17` no longer works — it times out. Two things are
needed: Tailscale connected to the owner's tailnet, and that machine's own key in the server's `authorized_keys`.

`vps` is an alias in `~/.ssh/config`; `pnpm db:pull` uses the name `balitrade` for the same server. On a machine that
does not have them yet:

```
Host vps balitrade
    HostName 100.84.213.5
    Port 28422
    User ubuntu
    IdentityFile ~/.ssh/<this machine's key>
    IdentitiesOnly yes
```

Older `balitrade` and `balitrade-db` entries that still point at `43.133.155.17` (the owner's Windows laptop) need the
`HostName` and `Port` above.

An assistant working from the owner's machine can use the same alias, once the key is unlocked in the SSH agent.

- `ssh vps` times out → Tailscale is off, on this machine or on the server.
- `Permission denied (publickey)` → the key is locked or not registered on the server.
- Tailscale itself is broken → log in as `ubuntu` through **Web Console** in the VPS provider's panel. It does not use SSH.

The server side is `/etc/ssh/sshd_config.d/00-key-only.conf`, `01-ports.conf`, and a ufw rule for `28422` on
`tailscale0`. **Do not reopen port 22** to work around a login problem.

| | |
|---|---|
| Host | public `43.133.155.17` (web only), Tailscale `100.84.213.5` (SSH), Singapore, Ubuntu 24.04, 4 GB RAM, 2 vCPU, swap on |
| User | `ubuntu` (passwordless `sudo`) |
| Open to the internet | 80, 443 only (ufw) |
| Open to Tailscale only | 28422 (SSH) |

**Home ISPs in Indonesia block outbound port 5432**, so the owner's laptop cannot reach a remote PostgreSQL
directly. This never blocks real work:

- develop against the local Docker PostgreSQL (`pnpm db:up`), filled with a copy of this server's database by
  `pnpm db:pull` (`pg_dump` runs here over SSH, read only; see README "Getting started"),
- run production migrations **from the VPS**, or through a tunnel (below),
- read production data over `ssh` + `psql`.

```bash
# only if you really need the VPS database from the laptop; pick a free local port (5433 and 5434 are in use
# on the owner's Windows laptop: another project's container, and the `balitrade-db` alias in ~/.ssh/config)
ssh -N -L 5434:localhost:5432 vps
```

While that tunnel is open, point `DATABASE_URL` in `apps/api/.env` at that port — **and put it back
afterwards**, or every local command fails with a confusing connection error. The e2e tests cannot follow it
there: they only run against `E2E_DATABASE_URL`, a local `*_test` database.

## 2. What runs where

```
/home/ubuntu/
├─ infra/          shared nginx — owns ports 80 and 443, one conf.d/ file per project
│  ├─ docker-compose.yml
│  └─ conf.d/{umkm,balitrade}.conf
├─ project/        the owner's other API (umkm-api, its database is on Supabase)
└─ balitrade/      this app: balitrade-web + balitrade-api
   ├─ docker-compose.yml
   └─ .env          ← never committed; chmod 600
```

All three join one Docker network, `edge`, created by hand once (`docker network create edge`). nginx reaches
the apps by container name; **the app containers publish no ports to the host at all**.

Keeping nginx in its own folder is deliberate: it used to live in `project/docker-compose.yml`, where a routine
`docker compose down` would have taken every site on the machine offline.

PostgreSQL 16 runs **natively on the host**, not in Docker, so no `compose down -v` can delete the data.
Copies of the server files are in `deploy/` in this repo.

| URL | Goes to |
|---|---|
| `https://projectbali.my.id` | `balitrade-web:3000` |
| `https://www.projectbali.my.id` | redirect to the apex |
| `https://api.projectbali.my.id` | `balitrade-api:4000` |
| `https://api.tokotimika.my.id` | `umkm-api:4000` (not ours — do not touch) |

## 3. Deploying a new version

CI builds, **you deploy**. Pushing to `main` runs the checks and pushes two images to GHCR; nothing reaches
the VPS on its own.

```bash
cd /home/ubuntu/balitrade
docker compose pull
docker compose up -d
```

To roll back, pin the previous image in `.env` and bring it up again:

```bash
IMAGE_TAG=sha-<full commit sha>
```

**After a migration is added, apply it BEFORE pulling the new image** — a migration that only adds tables and
columns leaves the running version working, so there is no downtime that way round.

The runtime image is lean and has no Prisma CLI, and Prisma 7 refuses a `url` in the schema file, so the
migration runs in a throwaway Node container **on the VPS**. The database password is read from the server's
own `.env` inside the command, so it never reaches a laptop or a terminal (proven 2026-11-12, T26):

```bash
# 1. on the laptop: a schema without the client generator, plus a config that needs no dotenv
mkdir -p /tmp/mig && cp apps/api/prisma/schema.prisma /tmp/mig/ && cp -R apps/api/prisma/migrations /tmp/mig/
#    delete the `generator client { ... }` block from /tmp/mig/schema.prisma, then write /tmp/mig/prisma.config.ts:
#      import { defineConfig, env } from 'prisma/config';
#      export default defineConfig({ schema: 'schema.prisma', migrations: { path: 'migrations' },
#                                    datasource: { url: env('DATABASE_URL') } });
scp -r /tmp/mig/. vps:/home/ubuntu/migrate-tmp/

# 2. on the VPS
DB=$(grep -m1 "^DATABASE_URL=" /home/ubuntu/balitrade/.env | cut -d= -f2-)
docker run --rm --network edge -v /home/ubuntu/migrate-tmp:/w -w /w -e DATABASE_URL="$DB" \
  node:22-alpine sh -c "npm init -y && npm i prisma@7.10.1 && ./node_modules/.bin/prisma migrate deploy"

# 3. clean up — npm ran as root inside the container, so plain rm is denied
sudo rm -rf /home/ubuntu/migrate-tmp
```

Three traps, all hit once:
- `npx prisma` installs into a temp cache, so `prisma.config.ts` cannot resolve `prisma/config`. Install prisma
  **into the work directory** instead, as above.
- Prisma 7 rejects `url = env("DATABASE_URL")` inside `datasource` (error P1012). It belongs in the config file.
- `docker compose pull && up -d` over SSH may finish the work and then hang without returning. Check with
  `docker ps` (uptime) and `docker inspect -f '{{.Image}}'` against `docker images` rather than assuming it failed.

Housekeeping, now and then: `docker image prune -a`.

## 3b. R2: CORS, and why uploads worked locally but not on the server

The browser PUTs straight to R2, so **every bucket needs a CORS policy naming each origin the web app is
served from**. This is bucket configuration, not code, and the API tokens are scoped to objects only, so it
can only be changed in the Cloudflare dashboard (R2 → bucket → Settings → CORS Policy).

Learned 2026-11-12, after a seller on the live site got a bare `403 Forbidden` on upload: the policy on
`eksportir-testing` listed `http://localhost:3000` and nothing else, from early development. Uploads had
therefore never worked from any deployed site — the path simply had not been exercised in a browser before.
`eksportir-private` had no policy at all, so payment proofs and QC files would have failed everywhere.

**The policy actually in force since 2026-11-12** (copy this when adding a domain or a bucket).

`eksportir-testing` (public — product photos):

```json
[
  {
    "AllowedOrigins": ["https://projectbali.my.id", "http://localhost:3000"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

`eksportir-private` (private — payment proofs, QC files):

```json
[
  {
    "AllowedOrigins": ["https://projectbali.my.id", "http://localhost:3000"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["Content-Type"],
    "MaxAgeSeconds": 3600
  }
]
```

> **When the production domain is chosen, add it to BOTH buckets.** Forgetting looks exactly like this
> incident: a 403 with no useful message, and only on the deployed site.

`MaxAgeSeconds` is worth having — without it the browser sends a preflight before *every* PUT, so ten
photos cost ten extra round trips. `GET` is not needed by today's code (`<img>` tags and `window.open`
do not go through CORS) but costs nothing: CORS governs what browser JavaScript may read, never whether a
file is public.

To check a policy without dashboard access, send a real preflight — no credentials needed:

```bash
curl -s -o /dev/null -D- -X OPTIONS \
  -H 'Origin: https://projectbali.my.id' \
  -H 'Access-Control-Request-Method: PUT' \
  "https://<account>.r2.cloudflarestorage.com/<bucket>/x"
```

`204` with an `access-control-allow-origin` header means it is configured; `403` means it is not.

## 3c. DNS and the photo domain

Since 2026-11-18 the DNS for `projectbali.my.id` is managed by **Cloudflare** (nameservers `khloe` and
`yisroel.ns.cloudflare.com`); the domain itself is still **registered and renewed at Sumopod**. The three records
`@`, `www` and `api` are A records to `43.133.155.17` set to **DNS only (grey cloud)**: proxying them would put
Cloudflare in front of nginx, certbot and the chat WebSocket, and nothing here is set up for that.

Product photos are served from **`https://media.projectbali.my.id`**, a custom domain on the public bucket
`eksportir-testing` (Cloudflare creates and proxies its CNAME itself, so leave that one orange). That is the value of
`R2_PUBLIC_BASE_URL` on the server and in local `.env` files. The old `pub-…r2.dev` URL was replaced because
testers on Telkomsel mobile data could not load it, and Cloudflare rate-limits `r2.dev` as development-only.
Changing the base URL needs no data change: the database stores object keys and the API builds URLs on read.
The server's previous `.env` is kept as `/home/ubuntu/balitrade/.env.bak-2026-11-18`.

Check it from any machine:

```bash
nslookup -type=NS projectbali.my.id 8.8.8.8      # expect *.ns.cloudflare.com
curl -s -o /dev/null -w '%{http_code}\n' https://media.projectbali.my.id/<key-of-any-photo>   # expect 200
```

> The `r2.dev` URL is still switched on (2026-11-18) as a fallback; switch it off in the bucket's settings once
> the new domain has been in use for a while. For the production `.com`, start on Cloudflare DNS and give its
> public bucket a custom domain from day one.

## 4. Certificates

certbot on the host, **standalone** mode. One certificate covers `projectbali.my.id`, `www.` and `api.`;
`api.tokotimika.my.id` has its own. Renewal is automatic (`certbot.timer`).

Standalone needs port 80 free, so the renewal hooks stop and start nginx:

```
pre_hook  = docker stop nginx
post_hook = docker start nginx
```

**Every site on the box is down for ~30 seconds during a renewal.** Switching to `webroot` would remove that;
it has not been done so as not to disturb a working setup.

> **If you ever rename or replace the nginx container, edit those hooks** in
> `/etc/letsencrypt/renewal/*.conf`. A rename without updating them breaks renewal **silently** — nothing
> fails until the certificate expires months later. Verify with:

```bash
sudo certbot renew --dry-run
```

## 5. The database on the VPS

Native PostgreSQL 16, database `balitrade`, role `balitrade`. Three settings let containers reach it, and all
three are needed:

- `listen_addresses` includes the Docker bridge addresses (`172.17.0.1`, `172.18.0.1`, `172.19.0.1`) and
  **never** the public address;
- `pg_hba.conf` has `host balitrade balitrade 172.16.0.0/12 scram-sha-256`;
- ufw allows `5432` from `172.16.0.0/12` only.

> Without the ufw rule the connection **times out** instead of being refused — a symptom that reads like a
> dead database and can cost an afternoon.

Reading the data:

```bash
ssh vps "sudo -u postgres psql -d balitrade"
```

## 6. Secrets

`/home/ubuntu/balitrade/.env` (chmod 600) holds everything the API needs. Nothing there is in git;
`.env.prod.example` in the repo shows the shape.

The admin password lives in that file. Read it on the server, never over chat:

```bash
grep ADMIN_PASSWORD /home/ubuntu/balitrade/.env
```

> **The seed does not update an existing admin** (`upsert` with `update: {}`), so re-running it will not
> change a password. To change one, hash it with the project's scrypt format
> (`apps/api/src/common/password.ts`) and `UPDATE users SET password_hash = …`.

**Still open:** `R2_PRIVATE_BUCKET` names the same bucket as `R2_PUBLIC_BUCKET`, so payment proofs are
readable by anyone holding the URL. Create a second R2 bucket with public access off and point that variable
at it. One line, no code change.

## 7. GitHub

The repo is **public**: `oscarhermawan17/eksportir-app`. Workflow runs can be read without a token, which is
useful for checking a build:

```bash
curl -s "https://api.github.com/repos/oscarhermawan17/eksportir-app/actions/runs?per_page=1"
```

Per-step results come from the run's `jobs_url`. **Step logs need admin rights**, so reading them means
opening the job page in the browser and expanding the failed step.

One repository variable is required, under Settings → Secrets and variables → Actions → **Variables**
(not Secrets, and not *Environment* variables — the workflow declares no environment, so those are invisible
to it):

| Name | Value |
|---|---|
| `NEXT_PUBLIC_API_URL` | `https://api.projectbali.my.id/api` |

It is baked into the web bundle at build time, which is why a web image built for one environment cannot be
reused in another. The job fails on purpose when it is missing, rather than pushing a broken image.

## 8. Before anything real happens here

- [ ] Split off a private R2 bucket (section 6).
- [ ] Real payment details in `.env` and `PAY_MOCK=false` — until then the payment page warns that the
      account numbers are placeholders.
- [ ] `pg_dump` to R2 on a schedule, **with a restore actually tried once** (T24). While the database shares a
      box with the app, that backup is the only thing between a dead disk and losing every order record.
