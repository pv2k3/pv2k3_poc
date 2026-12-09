# Deploying the MF Document Registry: rate limiting and security

*Last updated 9 December 2026.*

How to deploy the registry so it is safe to expose, and how its rate limiting works and is configured. Everything here matches the code in `mf-document-registry/`. For the post-deploy test steps see `mf-document-registry/docs/live-deployment-testing.md`.

## 1. What you are deploying

| Part | Role | Exposed to the internet? |
| --- | --- | --- |
| API (`node src/server.ts`) | Serves `/v1/*`, `/healthz`, `/readyz` | **Only through the TLS proxy** |
| Worker (`node src/jobs/scheduler.ts`) | Fetches publisher pages, runs jobs | No |
| PostgreSQL 17 (external, with TLS) | All registry data, job queue, rate-limit counters | **Never** |
| Redis 7 (optional) | 5-second search cache only | **Never** |
| Caddy proxy (`compose.proxy.yaml`) | TLS, HTTPS redirect, HSTS, health-checked upstream | Yes: ports 80 and 443 |

## 2. Deploy in six steps

**1. Provision PostgreSQL 17 with TLS, then generate secrets and write `.env` (never commit it).**

The bundled `db` service in `compose.yaml` is for local development only: it has a fixed development password and no TLS, so it cannot satisfy production mode. Use a managed PostgreSQL (or your own with TLS) reachable by a **direct** connection, create an empty `registry` database, and use its connection string. If the provider's certificate authority is not in the container's trust store, add it (Prisma `sslcert` parameter and `NODE_EXTRA_CA_CERTS` for the lock connections).

```sh
API_KEY_SECRET=$(openssl rand -base64 48)      # 43+ characters, required
```

```env
APP_ENV=production
DATABASE_URL=postgresql://<user>:<password>@<db-host>:5432/registry?sslmode=require&sslaccept=strict
API_KEY_SECRET=<generated above>
SCRAPER_CONTACT=ops@yourcompany.com
ENABLE_AMFI=true
TRUST_PROXY=1
ALERT_WEBHOOK_URL=https://hooks.example.com/...
DOMAIN=registry.example.com
```

**2. Point DNS** for `DOMAIN` at the host and open ports 80 and 443 only.

**3. Start the stack with the proxy overlay.**

```sh
docker compose -f compose.yaml -f compose.prod.yaml -f compose.proxy.yaml up -d --build --wait
```

`compose.prod.yaml` stops the bundled database and feeds your `DATABASE_URL` to the setup, API and worker services (setup runs migrations and the seed). The proxy overlay removes the API's published port, sets `TRUST_PROXY=1`, turns Swagger and the demo-token route off, and adds Caddy with an automatic certificate.

**4. Create the admin key once, then store it in a secret manager.**

```sh
docker compose -f compose.yaml -f compose.prod.yaml -f compose.proxy.yaml exec -T api node scripts/create-admin.ts
```

**5. Create one read client per consumer** (see section 4).

**6. Verify:**

```sh
BASE_URL=https://registry.example.com READ_TOKEN=... ADMIN_TOKEN=... EXPECT_ENV=production \
  node scripts/smoke-live.mjs
```

Expect `0 failed`. In production mode it also fails if the demo-token or Swagger routes are reachable.

### Production start-up checks (the service refuses to start otherwise)

| Check | Rule |
| --- | --- |
| `APP_ENV` | Must be set to `development` or `production`. There is no default. |
| `DATABASE_URL` | Must include `sslmode=require` and `sslaccept=strict` when `APP_ENV=production`. |
| `API_KEY_SECRET` | At least 43 characters and must not contain "development" or "change-me". |
| `SCRAPER_CONTACT` | Worker only: must be a valid email (publishers see it in the User-Agent). |

Use a **direct** PostgreSQL connection. Job exclusivity relies on session advisory locks, which break behind a transaction-mode pooler (PgBouncer, port 6432). The service logs `database_pooler_suspected` if the URL looks pooled.

## 3. How rate limiting works

There are two separate limits.

### 3.1 Per-client quota (authenticated requests)

| Property | Behaviour |
| --- | --- |
| Scope | One counter per **client** (not per key, not per IP). All keys of a client share it. |
| Window | Fixed one-minute windows (`date_trunc('minute', ...)`). The counter resets at each minute boundary. |
| Limit | `rateLimit` of the client: default **600** per minute, allowed range 1 to 100,000. |
| Storage | PostgreSQL table `ClientRateWindow`, updated atomically. It is shared by every API replica, so the limit holds across replicas. Redis is not involved. |
| Over the limit | HTTP `429` with a `Retry-After` header (seconds until the next minute). |
| Cleanup | The worker deletes windows older than 24 hours every hour. |

Two practical effects to know:

- **Boundary bursts.** A fixed window allows up to twice the limit across a minute boundary (for example the last second of one minute and the first of the next).
- **Block reservation.** To save database round trips, each API process reserves requests in blocks of `limit / 50` (at most 16) and serves them from memory. Unused reserved requests are lost at the end of the minute, so with several replicas a client can see a `429` slightly before its full limit. For small limits (under 100) the block size is 1, so counting is exact.

### 3.2 Failed-authentication limit (per address)

Bad tokens cost a database lookup, so they are cut off earlier:

| Property | Behaviour |
| --- | --- |
| Scope | Per source IP address, in memory per API process |
| Limit | More than **30 failed authentications in 60 seconds** |
| Result | `429` with `Retry-After: 60`, returned **before** any database lookup. Valid keys from that address are also refused until the window ends. |

This needs the real client address. Behind a proxy set `TRUST_PROXY=1` (one hop, as with the bundled Caddy). Without it every request appears to come from the proxy's address, and one noisy client can lock out everyone.

If you see a burst of `429` right after `401`, a client has a wrong token. Fix the token and wait 60 seconds.

## 4. Configuring rate limits per client

Rate limits are set per client through the admin API. Use the admin key.

```sh
# Create a client with its own limit (requests per minute) and first key
curl -sS -X POST https://registry.example.com/v1/admin/clients \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"partner-a","scope":"read","rateLimit":300}'
# response: { client, keyId, token }   <- the token is shown once

# Change the limit or scope later
curl -sS -X PATCH https://registry.example.com/v1/admin/clients/<clientId> \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"rateLimit":1200}'

# List clients and key IDs (never returns key hashes)
curl -sS https://registry.example.com/v1/admin/clients -H "authorization: Bearer $ADMIN_TOKEN"
```

Sizing guidance:

| Consumer | Suggested `rateLimit` per minute |
| --- | --- |
| Interactive app search box | 300 to 600 |
| Back-end service polling `/v1/changes` | 60 to 120 (poll every 30 to 60 seconds) |
| Bulk sync job | 1,200 to 3,000, one client, kept separate from interactive use |
| Smoke or monitoring probe | 60 |

Give each consumer its own client so one cannot use up another's quota. A client that needs more than 16 requests in a burst gets block reservation; very small limits are counted exactly.

Search is the expensive call. Redis caches identical searches for 5 seconds, so keep `REDIS_URL` set in production.

## 5. Securing it

### 5.1 Network

| Control | How |
| --- | --- |
| Only 80 and 443 public | The proxy overlay removes the API port mapping. Do not publish PostgreSQL (5432) or Redis (6379). |
| Host firewall | Allow inbound 80/443 (and SSH from your own addresses). Deny everything else. |
| Database access | Keep it on the internal Docker network or a private subnet. Require TLS (`sslmode=require`). |
| Outbound | The worker needs HTTPS to `www.sebi.gov.in`, `amc.ppfas.com`, `www.360.one`, `x-docket.360.one`, and (if enabled) `portal.amfiindia.com`. It refuses any other host and any non-public address. |

### 5.2 Transport and headers

The bundled Caddy gives automatic HTTPS, HTTP to HTTPS redirect (308), gzip, and `Strict-Transport-Security: max-age=31536000`. The API itself always sends `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, and does not send `X-Powered-By`. There is no CORS: the API is for server-to-server use. If a browser app must call it directly, add a CORS policy at the proxy for that origin only, and never place an admin key in browser code.

### 5.3 Keys and secrets

| Topic | What the system does | What you do |
| --- | --- | --- |
| Key format | `mfk_<16 hex prefix>_<43 char secret>`. Only a keyed hash (HMAC-SHA-256 with `API_KEY_SECRET`) is stored; compare is constant-time. | Treat tokens like passwords. They are shown once. |
| Scopes | `read` for all `/v1` reads; `admin` also for `/v1/admin/*` (a read key gets `403`). | Use read keys for consumers. Keep the admin key off servers that do not need it. |
| Rotation | `POST /v1/admin/keys/{keyId}/rotate` issues a new key; the old one works for 15 more minutes. | Rotate on a schedule and when staff leave. |
| Revocation | `POST /v1/admin/keys/{keyId}/revoke` blocks the key immediately. | Revoke any leaked key at once. |
| Rotating the signing secret | Changing `API_KEY_SECRET` invalidates every key. | Put the old value in `API_KEY_SECRET_PREVIOUS`, set the new `API_KEY_SECRET`, restart, re-issue keys, then remove the previous value. |
| Audit | Every admin write is recorded in `AuditLog` with the client ID. | Review it periodically. |

### 5.4 Application hardening already in place

| Control | Detail |
| --- | --- |
| Input validation | Every query and body is schema-validated; bad input returns `400`, never a stack trace. A NUL byte anywhere returns `400`. |
| Body and time limits | JSON bodies up to 32 KB; request timeout 30 s; header timeout 10 s. |
| SQL | Parameterised queries only. |
| SSRF protection | Outbound fetches are limited to an HTTPS host allowlist, no custom ports or credentials, redirects re-checked, and DNS answers pinned and refused if non-public. The worker also honours `robots.txt` and rate-limits itself per host. |
| Process | Containers run as a non-root user; the API drains connections on shutdown. |
| Errors | `application/problem+json`; server errors never leak details. |
| Write protection | API writes wait at most 10 seconds for the registry write lock, then return `503` with `Retry-After` rather than hanging. |

### 5.5 Production-only switches

| Setting | Production value | Why |
| --- | --- | --- |
| `APP_ENV` | `production` | Enables the start-up checks above. |
| `ENABLE_SWAGGER_AUTH` | unset or `false` | The Swagger UI and `POST /v1/auth/demo-token` exist only when `APP_ENV=development`. Confirm with the smoke script. |
| `ENABLE_AMFI` | `true` if you want automatic discovery | Otherwise add AMCs and schemes through the admin API. |
| `AMFI_ALLOW_SHRINK` | unset | Set `true` for one run only after reviewing a deliberate large AMFI reduction. |

## 6. Adding a second layer of rate limiting at the edge

The per-client quota protects fairness between clients but not raw volume: every request, including rejected ones, reaches the API. For public exposure add a coarse limit in front of it.

| Option | Notes |
| --- | --- |
| Cloud WAF or load balancer (AWS WAF, Cloudflare, GCP Armor) | Easiest. Rate-limit by IP, for example 600 requests per minute, and block known bad bots. |
| Nginx `limit_req` in place of Caddy | Replace the proxy service with nginx and `limit_req_zone $binary_remote_addr zone=api:10m rate=20r/s;`. |
| Caddy rate-limit plugin | The stock `caddy:2-alpine` image has no rate limiter. A plugin needs a custom Caddy build. |
| IP allow-list | If consumers are a few known servers, allow only their addresses at the firewall or proxy. This is the strongest control. |

Set the edge limit above your largest legitimate client so it only stops abuse.

## 7. Scaling and keeping the limits correct

- More API replicas share the same PostgreSQL counters, so per-client limits stay correct. Apply `TRUST_PROXY` consistently on every replica.
- `compose.scale.yaml` and `docker/haproxy.cfg` show a health-checked, load-balanced setup with HAProxy on `/readyz`.
- Only one background job runs at a time across all workers by design. Extra workers add failover, not speed.
- Keep PostgreSQL connections per replica modest. Enlarging the pool did not help in testing.

## 8. Operations checklist

- [ ] `APP_ENV=production`, TLS-only database URL, generated 43+ character secret.
- [ ] Only ports 80 and 443 reachable from outside; PostgreSQL and Redis not published.
- [ ] `TRUST_PROXY` set to the real number of proxy hops.
- [ ] One read client per consumer with a sized `rateLimit`; admin key in a secret manager.
- [ ] Edge rate limit or IP allow-list in place.
- [ ] `ALERT_WEBHOOK_URL` set and tested; worker health check green in `docker compose ps`.
- [ ] PostgreSQL backups scheduled and a restore tested.
- [ ] `scripts/smoke-live.mjs` passes with `EXPECT_ENV=production`.
- [ ] Key rotation schedule agreed; audit log reviewed.

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Service exits at start with "Invalid environment variables" | `APP_ENV` missing, weak secret, or database URL without strict TLS | Fix the setting named in the message. |
| `429` on valid requests right after some `401`s | Failed-auth limit tripped for that address | Correct the token; wait 60 s. Check `TRUST_PROXY` if many clients share one address. |
| `429` with a valid key | Client exceeded its per-minute quota | Read `Retry-After`; raise `rateLimit` with `PATCH /v1/admin/clients/{id}` if justified. |
| One client blocked while its limit is not reached | Block reservation across several replicas | Raise the limit slightly, or use one replica for tiny limits. |
| `503` with `Retry-After` on an admin write | A long ingestion job holds the write lock | Retry after a few seconds. |
| Demo-token or Swagger reachable in production | `APP_ENV` is not `production` | Set it and restart; re-run the smoke script. |
| Every request logs the same client address | `TRUST_PROXY` not set behind the proxy | Set `TRUST_PROXY=1`. |
