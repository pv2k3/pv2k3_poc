# Deploying the MF Document Registry on Google Cloud (GCP)

*Last updated 9 December 2026.*

Step by step: Compute Engine VM running Docker Compose, Cloud SQL for PostgreSQL, a static IP and DNS name, and automatic HTTPS. For rate limiting and security details see `DEPLOY_RATE_LIMIT_AND_SECURITY.md`. For checks after deploying see `mf-document-registry/docs/live-deployment-testing.md`.

## What was tested and what was not

| Tested locally | Not tested (no GCP access) |
| --- | --- |
| The app in `APP_ENV=production` against a PostgreSQL that requires strict TLS with a private CA, using `compose.prod.yaml` plus `compose.gcp.yaml`: migrations, seed, API, worker, and `/readyz` all worked. Without the CA the same setup fails with "certificate verify failed", so the TLS is really verified. | Every `gcloud` command below. They follow the usual Google Cloud syntax, but flag names and defaults change, so read the output of each command and run `gcloud <command> --help` if one is rejected. |
| The Caddy HTTPS proxy overlay, HTTP-to-HTTPS redirect, HSTS, and the smoke script through it. | Whether Cloud SQL's server certificate passes hostname verification with your connection address. Step 6 is a mandatory check for this. |

## Why this layout

- The worker is a long-running scheduler that holds database session locks, so it needs a normal always-on server. That rules out Cloud Run for it.
- The API and worker run as containers on one VM. This is the layout that was tested.
- Cloud SQL gives backups, point-in-time recovery and TLS, which the bundled development database does not.

Plan for roughly: VM `e2-standard-2` (2 vCPU, 8 GB) and Cloud SQL `db-custom-2-7680`. Measure and resize later.

## Step 0: Prerequisites

- A GCP project with billing enabled and the `gcloud` CLI signed in (`gcloud auth login`).
- A domain name you control.
- An ops email address (publishers see it in the User-Agent).

Set variables once in your terminal:

```sh
export PROJECT=your-project-id
export REGION=asia-south1          # Mumbai: close to the Indian publishers
export ZONE=asia-south1-a
export DOMAIN=registry.yourcompany.com
gcloud config set project $PROJECT
```

## Step 1: Enable the APIs

```sh
gcloud services enable compute.googleapis.com sqladmin.googleapis.com \
  servicenetworking.googleapis.com secretmanager.googleapis.com logging.googleapis.com monitoring.googleapis.com \n  iap.googleapis.com
```

## Step 2: Private network access for Cloud SQL

Cloud SQL gets a private IP inside your VPC, so the database is never reachable from the internet.

```sh
gcloud compute addresses create google-managed-services-default \
  --global --purpose=VPC_PEERING --prefix-length=16 --network=default
gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com \
  --ranges=google-managed-services-default --network=default
```

## Step 3: Create the Cloud SQL instance (PostgreSQL 17)

```sh
gcloud sql instances create registry-pg \
  --database-version=POSTGRES_17 --edition=ENTERPRISE \
  --tier=db-custom-2-7680 --region=$REGION \
  --network=default --no-assign-ip \
  --ssl-mode=ENCRYPTED_ONLY \
  --server-ca-mode=GOOGLE_MANAGED_CAS_CA \
  --backup-start-time=21:00 --enable-point-in-time-recovery \
  --availability-type=ZONAL

gcloud sql databases create registry --instance=registry-pg
gcloud sql users create registry --instance=registry-pg --password="$(openssl rand -base64 24)"
```

Write down the generated password; you will put it in `.env` (or Secret Manager) in Step 8. For high availability use `--availability-type=REGIONAL`.

Why these flags: `ENCRYPTED_ONLY` refuses plain connections (the app requires strict TLS in production), and the per-instance CA mode gives the server certificate a DNS name that the app can verify. The registry's migration creates the `pg_trgm` extension; the `registry` user created this way is allowed to do that.

Collect the connection details:

```sh
gcloud sql instances describe registry-pg \
  --format='value(ipAddresses[0].ipAddress)'     # private IP
gcloud sql instances describe registry-pg \
  --format='value(dnsName)'                      # instance DNS name (prefer this as the host)
gcloud sql instances describe registry-pg \
  --format='value(serverCaCert.cert)' > server-ca.pem   # CA certificate to trust
```

## Step 4: Reserve an IP and create the VM

```sh
gcloud compute addresses create registry-ip --region=$REGION

gcloud compute instances create registry-vm \
  --zone=$ZONE --machine-type=e2-standard-2 \
  --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-balanced \
  --address=registry-ip --tags=registry-web \
  --scopes=cloud-platform
```

The `cloud-platform` scope lets the VM read Secret Manager (if you use it in Step 8) once you grant its service account access.

## Step 5: Firewall and DNS

```sh
# Public web traffic only
gcloud compute firewall-rules create registry-allow-web \
  --network=default --direction=INGRESS --allow=tcp:80,tcp:443 \
  --target-tags=registry-web --source-ranges=0.0.0.0/0

# SSH only through Google's Identity-Aware Proxy (no public SSH)
gcloud compute firewall-rules create registry-allow-iap-ssh \
  --network=default --direction=INGRESS --allow=tcp:22 \
  --target-tags=registry-web --source-ranges=35.235.240.0/20

gcloud compute addresses describe registry-ip --region=$REGION --format='value(address)'
```

Create an `A` record for `$DOMAIN` pointing to that address (in Cloud DNS or your registrar). Wait until `nslookup $DOMAIN` returns it; Caddy needs this to get a certificate. Ports 80 and 443 must be open for that.

If your consumers are a few known servers, restrict `--source-ranges` of the web rule to their IPs instead of `0.0.0.0/0`. That is the strongest access control.

## Step 6: Check that TLS verification will work (do not skip)

This is the one part I could not test on GCP. From the VM (Step 7) run:

```sh
sudo apt-get install -y postgresql-client
psql "host=<DNS-NAME-OR-IP> port=5432 dbname=registry user=registry sslmode=verify-full sslrootcert=server-ca.pem" -c "select 1"
```

- **Works:** use that exact host value as `<DB_HOST>` in `.env`.
- **"server certificate ... does not match host name":** connect using the instance **DNS name** from Step 3 rather than the IP, and confirm the instance was created with `--server-ca-mode=GOOGLE_MANAGED_CAS_CA`. The app's production check requires strict verification, so do not weaken it; fix the host or CA instead.
- Do not use the Cloud SQL Auth Proxy here: it presents a plain local socket, which the strict check rejects.

## Step 7: Prepare the VM

```sh
gcloud compute ssh registry-vm --zone=$ZONE --tunnel-through-iap
```

On the VM:

```sh
# Docker Engine and the Compose plugin (official repository)
sudo apt-get update && sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker $USER && newgrp docker
docker compose version          # must be v2.24 or newer

# Keep container logs from filling the disk
echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

Copy the code onto the VM, from your computer:

```sh
gcloud compute scp --recurse ./mf-document-registry registry-vm:~ --zone=$ZONE --tunnel-through-iap
```

(or `git clone` your repository on the VM). Copy the CA file too:

```sh
gcloud compute scp server-ca.pem registry-vm:~/mf-document-registry/certs/server-ca.pem --zone=$ZONE --tunnel-through-iap
```

Create the `certs` folder on the VM first if it does not exist: `mkdir -p ~/mf-document-registry/certs`.

## Step 8: Configure secrets and `.env`

On the VM, in `~/mf-document-registry`. Generate the API signing secret and write the environment file, readable only by you:

```sh
cat > .env <<EOF
APP_ENV=production
DATABASE_URL=postgresql://registry:<DB_PASSWORD>@<DB_HOST>:5432/registry?sslmode=require&sslaccept=strict&sslcert=/certs/server-ca.pem
API_KEY_SECRET=$(openssl rand -base64 48)
SCRAPER_CONTACT=ops@yourcompany.com
ENABLE_AMFI=true
TRUST_PROXY=1
DOMAIN=registry.yourcompany.com
# ALERT_WEBHOOK_URL=https://hooks.example.com/...
EOF
chmod 600 .env
```

Replace `<DB_PASSWORD>` and `<DB_HOST>` with the Step 3 password and the host from Step 6. If the password contains URL special characters, URL-encode them.

Optional, better: keep the secrets in Secret Manager and build `.env` from it at deploy time:

```sh
printf %s "$(openssl rand -base64 48)" | gcloud secrets create registry-api-key-secret --data-file=-
# grant the VM's service account access, then on the VM:
gcloud secrets versions access latest --secret=registry-api-key-secret
```

Back the secret up somewhere safe: if `API_KEY_SECRET` is lost, every issued API key stops working.

## Step 9: Start the stack

```sh
cd ~/mf-document-registry
docker compose -f compose.yaml -f compose.prod.yaml -f compose.gcp.yaml -f compose.proxy.yaml up -d --build --wait
docker compose -f compose.yaml -f compose.prod.yaml -f compose.gcp.yaml -f compose.proxy.yaml ps
```

What happens: the `setup` container runs the database migrations and seed against Cloud SQL, then the API, worker, Redis and the Caddy proxy start. Caddy requests a certificate for `$DOMAIN` automatically.

Expect `api`, `worker`, `redis` and `caddy` all `healthy`. If the start fails, read `docker compose ... logs setup api`:

| Error | Meaning |
| --- | --- |
| `Invalid environment variables: APP_ENV...` | A required variable is missing or weak. |
| `P1011 ... certificate verify failed` | The CA file is missing or wrong, or the host does not match the certificate. Redo Step 6. |
| `Production DATABASE_URL requires sslmode=require and sslaccept=strict` | The URL is missing those two parameters. |
| Caddy cannot get a certificate | DNS has not propagated, or ports 80/443 are blocked. |

## Step 10: Verify

```sh
curl https://$DOMAIN/readyz            # {"status":"ready"}
curl -I http://$DOMAIN/healthz         # 308 redirect to https
```

## Step 11: Create keys

Shorten the long command with an alias on the VM:

```sh
alias dc='docker compose -f compose.yaml -f compose.prod.yaml -f compose.gcp.yaml -f compose.proxy.yaml'
dc exec -T api node scripts/create-admin.ts       # prints the admin token once
dc exec -T api node scripts/create-user.ts you@example.com "a-long-password" admin   # or role user; then log in with POST /v1/auth/login
```

Store the admin token in Secret Manager or a password manager. Then, from anywhere:

```sh
curl -sS -X POST https://$DOMAIN/v1/admin/clients \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"partner-a","scope":"read","rateLimit":300}'
```

Give each consumer its own read client and limit.

## Step 12: Load the data

Queue each job and wait for it to finish (one job runs at a time):

```sh
for job in amfi-master ppfas-factsheets 360-factsheets ppfas-offers ppfas-addenda sebi-drafts; do
  curl -sS -X POST https://$DOMAIN/v1/admin/jobs/$job/run -H "authorization: Bearer $ADMIN_TOKEN"; echo
done
curl -sS "https://$DOMAIN/v1/admin/job-runs?limit=10" -H "authorization: Bearer $ADMIN_TOKEN"
```

Each should end `SUCCEEDED` or `PARTIAL`. A source returning 0 items is a failure. On a local run the AMFI sync took about 20 seconds and the SEBI job about a minute.

## Step 13: Run the smoke test

From any machine with Node 24:

```sh
BASE_URL=https://$DOMAIN READ_TOKEN=... ADMIN_TOKEN=... EXPECT_ENV=production node scripts/smoke-live.mjs
```

You want `0 failed`. It also confirms the demo-token and Swagger routes are not exposed.

## Step 14: Rate limiting at the edge (before going public)

The per-client quota is built in (see `DEPLOY_RATE_LIMIT_AND_SECURITY.md`), but nothing stops raw floods before they reach the API. Choose one:

1. **IP allow-list (simplest).** In Step 5 restrict the web firewall rule to your consumers' IPs. Update it with `gcloud compute firewall-rules update registry-allow-web --source-ranges=IP1/32,IP2/32`.
2. **Cloud Armor (public APIs).** Cloud Armor attaches to an external Application Load Balancer, not to a bare VM. In outline: put the VM in an unmanaged instance group, create a backend service and an external HTTPS load balancer with a Google-managed certificate for `$DOMAIN`, then attach a rate-limit policy:

   ```sh
   gcloud compute security-policies create registry-armor
   gcloud compute security-policies rules create 1000 --security-policy=registry-armor \
     --action=rate-based-ban --rate-limit-threshold-count=600 --rate-limit-threshold-interval-sec=60 \
     --ban-duration-sec=300 --conform-action=allow --exceed-action=deny-429 \
     --enforce-on-key=IP --src-ip-ranges="*"
   gcloud compute backend-services update <backend-service> --security-policy=registry-armor --global
   ```

   With a load balancer in front, change the proxy overlay so Caddy listens on port 80 only and set `TRUST_PROXY=2` (load balancer plus Caddy). This path is more work and was not tested; use option 1 if consumers are known.

## Step 15: Backups, monitoring and alerts

| Task | How |
| --- | --- |
| Database backups | Already enabled in Step 3 (daily plus point-in-time recovery). Test a restore once: `gcloud sql instances clone registry-pg registry-restore-test --point-in-time=<timestamp>`, then delete the clone. |
| Uptime check | In Cloud Monitoring create an uptime check on `https://$DOMAIN/readyz` and an alert policy that emails you on failure. |
| Stale-data alerts | Set `ALERT_WEBHOOK_URL` in `.env` and run `dc up -d` again. The worker posts when a source goes stale. |
| Logs | The containers write JSON logs. Install the Ops Agent (`curl -sSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh && sudo bash add-google-cloud-ops-agent-repo.sh --also-install`) to send them to Cloud Logging, or read them with `dc logs`. |
| Disk | Docker log rotation was set in Step 7. Watch the boot disk in Monitoring. |

## Step 16: Updating, rolling back, tearing down

```sh
# Update (take a Cloud SQL backup first: gcloud sql backups create --instance=registry-pg)
cd ~/mf-document-registry && git pull
dc up -d --build --wait

# Roll back: check out the previous version, rebuild
git checkout <previous-commit> && dc up -d --build --wait
```

Database migrations only add things; do not restore the database to roll back unless a migration itself failed.

Teardown (this deletes data): `gcloud compute instances delete registry-vm --zone=$ZONE`, `gcloud sql instances delete registry-pg`, `gcloud compute addresses delete registry-ip --region=$REGION`, and the two firewall rules.

## Checklist

- [ ] Cloud SQL has no public IP and requires TLS; Step 6 check passed.
- [ ] Only ports 80 and 443 are open (SSH through IAP only).
- [ ] `.env` is `chmod 600`; `API_KEY_SECRET` and the DB password are backed up.
- [ ] All four containers healthy; `https://$DOMAIN/readyz` is ready.
- [ ] Admin key stored safely; one read client per consumer with a sized limit.
- [ ] Data jobs ran; smoke test shows 0 failed.
- [ ] Edge limit or IP allow-list in place.
- [ ] Uptime alert and webhook alert tested; a backup restore tested.
