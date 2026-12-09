# Deploy on GCP from zero to running: every step

*Last updated 9 December 2026.*

A beginner walkthrough. You need only a web browser. Everything runs in **Cloud Shell**, a terminal built into the Google Cloud website, so you install nothing on your PC. The project is taken from GitHub.

None of the GCP clicks or `gcloud` commands below were run by me (no GCP access). The application itself, the production TLS setup and the Compose files were tested locally. If a command is rejected, read the error; the reference version with more detail is `DEPLOY_GCP.md`.

**What you will end up with:** a Debian VM running the API, worker, Redis and an HTTPS proxy, connected to a private Cloud SQL PostgreSQL, reachable at `https://your-domain`.

**Time:** about 1.5 hours the first time, most of it waiting for the database to be created and DNS to update.

**Cost:** a VM, a database, a static IP and disk all bill while they exist. Delete them (Part 12) if you are only practising.

---

## Fast path: one script (IP address and one open port, no domain)

`scripts/deploy-gcp.sh` (in the repository) does Parts 2 to 12 below for you. It uses the VM's IP address on a single open port over plain HTTP, so you need no domain and no DNS step. It was tested here only against a simulated `gcloud` (flow, resume, error paths, the `.env` it writes and the Compose files it uses); the real GCP calls have not been run.

1. Open Cloud Shell (the `>_` icon in the Google Cloud console) and run (use your own email; publishers see it):

   ```sh
   git clone https://github.com/pv2k3/mf-document-registry.git
   cd mf-document-registry
   SCRAPER_CONTACT=you@example.com bash scripts/deploy-gcp.sh
   ```

   The repository is public, so no login is needed. If you make it private, clone with a GitHub token (`git clone https://<user>:<token>@github.com/pv2k3/mf-document-registry.git`) and the script will use that checkout.
2. Wait about 30 to 45 minutes the first time (the database takes 10 to 15 minutes). It prints the address, for example `http://34.x.x.x`, and saves the keys in `~/.registry-deploy/credentials`.
3. To update later: `cd mf-document-registry && git pull && SCRAPER_CONTACT=you@example.com bash scripts/deploy-gcp.sh`. Your data and keys are kept.

Useful settings: `PUBLIC_PORT=8080` (default 80), `ALLOW_FROM=203.0.113.7/32` (who may reach the port; default is everyone), `ENABLE_AMFI=false`, `RUN_JOBS=false`, `REGION=...`. Run it again any time: it reuses what exists. `bash deploy-gcp.sh --status` shows the address and `bash deploy-gcp.sh --destroy` deletes everything after you type a confirmation.

**Security note:** with no domain there is no HTTPS, so API keys cross the network unencrypted. Set `ALLOW_FROM` to your own address(es) as soon as you can, and add HTTPS when you have a domain (Part 11 onward of the long route, or `compose.proxy.yaml`).

The long route follows, if you prefer to run each step yourself or the script stops somewhere.

---

## Part 1: Account, project and Cloud Shell

1. Go to <https://console.cloud.google.com> and sign in with a Google account.
2. Create or accept a billing account (Billing menu). Without billing nothing below works.
3. Top bar, project picker, **New project**. Name it `mf-registry`, create it, and select it.
4. Click the **Activate Cloud Shell** button (the `>_` icon, top right). A terminal opens at the bottom. Click **Authorize** if asked.
5. In Cloud Shell, set your settings (replace the project ID and domain):

```sh
export PROJECT=your-project-id          # shown in the project picker (not the name)
export REGION=asia-south1               # Mumbai
export ZONE=asia-south1-a
export DOMAIN=registry.yourcompany.com  # a domain you control
gcloud config set project $PROJECT
```

Cloud Shell forgets variables if it restarts. If a later command complains about an empty value, run the block above again.

## Part 2: Turn on the services

```sh
gcloud services enable compute.googleapis.com sqladmin.googleapis.com \
  servicenetworking.googleapis.com secretmanager.googleapis.com \
  logging.googleapis.com monitoring.googleapis.com iap.googleapis.com
```

This takes a minute. Wait for it to print success.

## Part 3: Private network for the database

This lets the database have a private address that is not on the internet.

```sh
gcloud compute addresses create google-managed-services-default \
  --global --purpose=VPC_PEERING --prefix-length=16 --network=default

gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com \
  --ranges=google-managed-services-default --network=default
```

If it says the `default` network does not exist, create the network first in the console (VPC network, VPC networks, Create) or use your own network name in both commands and in Parts 4 to 6.

## Part 4: Create the database (Cloud SQL for PostgreSQL 17)

Console route: **SQL, Create instance, Choose PostgreSQL**. Command route (recommended, because every option is explicit):

```sh
gcloud sql instances create registry-pg \
  --database-version=POSTGRES_17 --edition=ENTERPRISE \
  --tier=db-custom-2-7680 --region=$REGION \
  --network=default --no-assign-ip \
  --ssl-mode=ENCRYPTED_ONLY \
  --server-ca-mode=GOOGLE_MANAGED_CAS_CA \
  --backup-start-time=21:00 --enable-point-in-time-recovery \
  --availability-type=ZONAL
```

This takes about 10 to 15 minutes. What the options mean:

| Option | Meaning |
| --- | --- |
| `--no-assign-ip` | No public address: only your VM can reach it. |
| `--ssl-mode=ENCRYPTED_ONLY` | Refuses unencrypted connections. The app requires TLS in production. |
| `--server-ca-mode=GOOGLE_MANAGED_CAS_CA` | Gives the certificate a DNS name that the app can verify. |
| `--backup-start-time`, point-in-time recovery | Daily backups and the ability to restore to a moment in time. |

Now create the database and a user. **Write down the password it prints**:

```sh
DB_PASSWORD=$(openssl rand -hex 24)
echo "DB password: $DB_PASSWORD"          # copy this somewhere safe now

gcloud sql databases create registry --instance=registry-pg
gcloud sql users create registry --instance=registry-pg --password="$DB_PASSWORD"
```

(`openssl rand -hex` avoids special characters, so the password needs no URL encoding.)

Collect three facts you need later:

```sh
gcloud sql instances describe registry-pg --format='value(ipAddresses[0].ipAddress)'
gcloud sql instances describe registry-pg --format='value(dnsName)'
gcloud sql instances describe registry-pg --format='value(serverCaCert.cert)' > server-ca.pem
ls -l server-ca.pem
```

Note the private IP and the **DNS name**. Prefer the DNS name as the database host. `server-ca.pem` is the certificate the app must trust; it should not be empty.

## Part 5: Reserve a fixed address and create the VM

A static IP keeps your domain pointing at the same place.

```sh
gcloud compute addresses create registry-ip --region=$REGION
gcloud compute addresses describe registry-ip --region=$REGION --format='value(address)'
```

Copy that address; you need it in Part 7.

**Create the VM.** Either run the command:

```sh
gcloud compute instances create registry-vm \
  --zone=$ZONE --machine-type=e2-standard-2 \
  --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-balanced \
  --address=registry-ip --tags=registry-web \
  --scopes=cloud-platform
```

or use the console: **Compute Engine, VM instances, Create instance**, then set:

| Field | Value |
| --- | --- |
| Name | `registry-vm` |
| Region / Zone | `asia-south1` / `asia-south1-a` |
| Machine configuration | General purpose, E2, `e2-standard-2` (2 vCPU, 8 GB) |
| Boot disk, Change | Debian GNU/Linux 12 (bookworm), 30 GB, Balanced persistent disk |
| Networking, Network tags | `registry-web` |
| Networking, Network interface, External IPv4 address | `registry-ip` (the reserved one) |
| Identity and API access | Allow full access to all Cloud APIs (needed only if you use Secret Manager) |

Click **Create**. In a minute the VM appears with a green tick.

## Part 6: Firewall rules

```sh
gcloud compute firewall-rules create registry-allow-web \
  --network=default --direction=INGRESS --allow=tcp:80,tcp:443 \
  --target-tags=registry-web --source-ranges=0.0.0.0/0

gcloud compute firewall-rules create registry-allow-iap-ssh \
  --network=default --direction=INGRESS --allow=tcp:22 \
  --target-tags=registry-web --source-ranges=35.235.240.0/20
```

The first lets the world reach the web ports (needed for HTTPS and for the free certificate). The second lets you connect for administration only through Google's secure tunnel, with no public SSH. Do not open any other ports. PostgreSQL and Redis must never be opened.

If your consumers are a few known servers, put their addresses in `--source-ranges` of the first rule instead of `0.0.0.0/0`. That is the strongest protection. Note the free certificate (Part 11) still needs port 80 and 443 reachable by Let's Encrypt, so use a restricted list only after the certificate is issued, or use the Cloud Armor route in `DEPLOY_GCP.md`.

## Part 7: Point your domain at the VM

At your domain provider (or Cloud DNS), create an **A record**:

| Name | Type | Value |
| --- | --- | --- |
| `registry` (for `registry.yourcompany.com`) | A | the address from Part 5 |

Check it from Cloud Shell. Repeat until it prints your address (DNS can take minutes to an hour):

```sh
nslookup $DOMAIN
```

## Part 8: Connect to the VM and install Docker

Console: **Compute Engine, VM instances**, click **SSH** next to `registry-vm` (opens a browser terminal). Or from Cloud Shell:

```sh
gcloud compute ssh registry-vm --zone=$ZONE --tunnel-through-iap
```

Everything in this Part runs **on the VM**:

```sh
sudo apt-get update && sudo apt-get install -y ca-certificates curl git unzip
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker $USER
echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
exit
```

The `exit` ends the session so the new group takes effect. Connect again, then confirm:

```sh
docker compose version     # must show v2.24 or newer
docker run --rm hello-world
```

Also install the PostgreSQL client for the TLS check:

```sh
sudo apt-get install -y postgresql-client
```

## Part 9: Get the project onto the VM

Pick one.

**Option A: Git (cleanest).** Push the `mf-document-registry` folder to a private repository, then on the VM:

```sh
git clone https://github.com/your-org/your-repo.git
cd your-repo/mf-document-registry      # adjust to where the folder is
```

**Option B: zip upload through Cloud Shell.**

1. On your Windows PC, in PowerShell, from the folder that contains `mf-document-registry` (the zip leaves out the large `node_modules` and `.git` folders):

   ```powershell
   tar -a -c -f registry.zip --exclude node_modules --exclude .git --exclude .env mf-document-registry
   ```

2. In Cloud Shell, click the three-dot menu, **Upload**, and pick `registry.zip`.
3. Copy it to the VM and unpack it there:

   ```sh
   gcloud compute scp registry.zip registry-vm:~ --zone=$ZONE --tunnel-through-iap
   gcloud compute ssh registry-vm --zone=$ZONE --tunnel-through-iap --command "unzip -o registry.zip"
   ```

From now on, on the VM:

```sh
cd ~/mf-document-registry
mkdir -p certs
```

**Copy the database certificate** (from Cloud Shell, where `server-ca.pem` was created in Part 4):

```sh
gcloud compute scp server-ca.pem registry-vm:~/mf-document-registry/certs/server-ca.pem --zone=$ZONE --tunnel-through-iap
```

## Part 10: Check that the database connection will verify (important)

On the VM, in `~/mf-document-registry`. Use the **DNS name** from Part 4 as the host:

```sh
psql "host=<DNS-NAME> port=5432 dbname=registry user=registry sslmode=verify-full sslrootcert=certs/server-ca.pem" -c "select 1"
```

Enter the database password when asked. Result:

- A table with `1`: good. Use exactly this host in `.env` below.
- "server certificate does not match host name": you used the IP. Use the DNS name.
- Cannot connect or times out: the VM and database are not on the same network. Recheck Parts 3 and 4 (`--network`, `--no-assign-ip`).

Do not continue until this works.

## Part 11: Configure and start the service

On the VM, in `~/mf-document-registry`, create the settings file. Replace the four placeholders:

```sh
cat > .env <<EOF
APP_ENV=production
DATABASE_URL=postgresql://registry:<DB_PASSWORD>@<DNS-NAME>:5432/registry?sslmode=require&sslaccept=strict&sslcert=/certs/server-ca.pem
API_KEY_SECRET=$(openssl rand -base64 48)
SCRAPER_CONTACT=<your-ops-email>
ENABLE_AMFI=true
TRUST_PROXY=1
DOMAIN=<your-domain>
EOF
chmod 600 .env
```

Back up the `API_KEY_SECRET` line somewhere safe (a password manager). If it is lost, every issued API key stops working.

Start everything (one long command, shortened with an alias for later):

```sh
alias dc='docker compose -f compose.yaml -f compose.prod.yaml -f compose.gcp.yaml -f compose.proxy.yaml'
dc up -d --build --wait
dc ps
```

The first start builds the image (a few minutes), runs the database migrations and seed, starts the API, worker and Redis, and the proxy asks for an HTTPS certificate for your domain automatically.

You want `api`, `worker`, `redis` and `caddy` all running and healthy. If not, read the logs:

```sh
dc logs setup
dc logs api worker caddy
```

| Message | Fix |
| --- | --- |
| `Invalid environment variables ...` | A setting in `.env` is missing or wrong (read which one is named). |
| `Production DATABASE_URL requires sslmode=require and sslaccept=strict` | The URL lost those two parameters. |
| `P1011 ... certificate verify failed` | CA file missing or wrong host. Redo Part 10. |
| Caddy cannot get a certificate | DNS has not updated yet (Part 7), or ports 80/443 are blocked. |

Then check it from anywhere:

```sh
curl https://$DOMAIN/readyz        # {"status":"ready"}
curl -I http://$DOMAIN/healthz     # 308 redirect to https
```

## Part 12: Create keys, load data, test

On the VM:

```sh
dc exec -T api node scripts/create-admin.ts
```

It prints a JSON with a `token`. **This is the admin key; it is shown once.** Save it in a password manager. Then use it (in Cloud Shell or your PC) as `ADMIN_TOKEN`:

```sh
export ADMIN_TOKEN=mfk_xxxxx   # the token you just saved

# One read key per consumer, with its own limit (requests per minute)
curl -sS -X POST https://$DOMAIN/v1/admin/clients \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"partner-a","scope":"read","rateLimit":300}'
```

Load the data. Queue the jobs and wait until each ends `SUCCEEDED` or `PARTIAL` (the worker runs one at a time):

```sh
for job in amfi-master ppfas-factsheets 360-factsheets ppfas-offers ppfas-addenda sebi-drafts; do
  curl -sS -X POST https://$DOMAIN/v1/admin/jobs/$job/run -H "authorization: Bearer $ADMIN_TOKEN"; echo
done
curl -sS "https://$DOMAIN/v1/admin/job-runs?limit=10" -H "authorization: Bearer $ADMIN_TOKEN"
```

A source that returns 0 items is a failure. Locally the AMFI job took about 20 seconds and the SEBI job about a minute.

Run the automated checks. In Cloud Shell, from the folder where you unzipped, or on your PC with Node 24:

```sh
BASE_URL=https://$DOMAIN READ_TOKEN=<a read token> ADMIN_TOKEN=$ADMIN_TOKEN EXPECT_ENV=production \
  node scripts/smoke-live.mjs
```

Pass means `0 failed`. It also confirms the demo and documentation pages are not exposed.

## Part 13: Make it safe to leave running

1. **Rate limits:** the per-client limit is built in. For public traffic add an edge limit or an IP allow-list; options are in `DEPLOY_RATE_LIMIT_AND_SECURITY.md` and `DEPLOY_GCP.md` (Step 14).
2. **Backups:** already enabled in Part 4. Prove a restore works once:

   ```sh
   gcloud sql instances clone registry-pg registry-restore-test
   gcloud sql instances delete registry-restore-test
   ```

3. **Monitoring:** console, **Monitoring, Uptime checks, Create**, URL `https://<your-domain>/readyz`, and add an email alert on failure.
4. **Stale-data alerts:** add `ALERT_WEBHOOK_URL=https://...` to `.env`, then run `dc up -d`. The worker posts there when a source stops updating.
5. **Keep the admin key and secret in Secret Manager or a password manager,** not in chat or email.

## Part 14: Updating and removing

**Update:** on the VM, take a backup first, then:

```sh
gcloud sql backups create --instance=registry-pg      # run in Cloud Shell
cd ~/mf-document-registry
# Option A: git pull    Option B: upload and unzip the new zip, keeping .env and certs/
dc up -d --build --wait
```

**Delete everything** (this destroys the data, and stops all billing from these resources):

```sh
gcloud compute instances delete registry-vm --zone=$ZONE
gcloud sql instances delete registry-pg
gcloud compute addresses delete registry-ip --region=$REGION
gcloud compute firewall-rules delete registry-allow-web registry-allow-iap-ssh
```

## One-page recap

1. Project, billing, Cloud Shell, variables.
2. Enable services.
3. Private network access.
4. Cloud SQL PostgreSQL 17 (private, TLS), database, user, CA file.
5. Static IP and the VM.
6. Firewall (80/443 public; SSH only through the tunnel).
7. DNS A record.
8. Connect to the VM, install Docker.
9. Copy the project and the CA file.
10. Verify the database TLS connection.
11. `.env`, `dc up -d --build --wait`, check `/readyz`.
12. Admin key, read keys, load data, smoke test.
13. Edge limit, backups test, monitoring, alerts.
14. Update and remove procedures.
