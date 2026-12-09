#!/usr/bin/env bash
# One-script deploy of the MF Document Registry to Google Cloud, reachable by IP address on one open port.
#
# Run it in Cloud Shell (https://console.cloud.google.com, the ">_" button). It creates, in this order:
#   APIs -> private networking -> Cloud SQL PostgreSQL 17 (private, TLS) -> static IP -> firewall -> VM
#   -> Docker + the app on the VM -> admin and read API keys -> data load -> smoke test.
# It is safe to run again: anything that already exists is reused, and secrets are kept in ~/.registry-deploy.
#
# Run (in Cloud Shell; nothing to upload):
#     git clone https://github.com/pv2k3/mf-document-registry.git
#     cd mf-document-registry
#     SCRAPER_CONTACT=you@example.com bash scripts/deploy-gcp.sh
#   The project files are taken from that checkout. A private repository needs a GitHub token when you clone.
#   Without a checkout the script downloads the repository itself (see GITHUB_TOKEN / REPO_URL below).
#
# Settings (environment variables, all optional except SCRAPER_CONTACT):
#   PROJECT          GCP project id (default: the one selected in Cloud Shell)
#   REGION / ZONE    default asia-south1 / asia-south1-a
#   PUBLIC_PORT      the one open port, default 80 (plain HTTP)
#   ALLOW_FROM       who may reach that port, comma separated CIDRs, default 0.0.0.0/0 (anyone)
#   SCRAPER_CONTACT  contact email sent to publishers (required)
#   ENABLE_AMFI      true|false, default true
#   ENABLE_DOCS      true|false, serve Swagger at /swagger/ (documentation only; calls still need a key), default false
#   RUN_JOBS         true|false, load the data after deploy, default true
#   GITHUB_TOKEN     token with read access, only for a private repository (never printed)
#   REPO_URL         another git repository to deploy; REPO_BRANCH (default main); REPO_SUBDIR if in a subfolder
#   SOURCE_DIR       an already unpacked project folder
#   SOURCE_ZIP       path to a zip of the project (older method)
#   MACHINE          VM type, default e2-standard-2
#   DB_TIER          Cloud SQL tier, default db-custom-2-7680
#   DB_AVAILABILITY  ZONAL (default) or REGIONAL (high availability)
#
# Commands:  bash deploy-gcp.sh            deploy or update
#            bash deploy-gcp.sh --destroy  delete everything this script created (asks for confirmation)
#            bash deploy-gcp.sh --status   show the address and credentials location
#
# WARNING: with no domain there is no HTTPS. API keys travel in clear text over HTTP. Set ALLOW_FROM to your own
# address(es) (for example ALLOW_FROM=203.0.113.7/32) for anything beyond a trial.

set -Eeuo pipefail

REGION="${REGION:-asia-south1}"
ZONE="${ZONE:-${REGION}-a}"
PUBLIC_PORT="${PUBLIC_PORT:-80}"
ALLOW_FROM="${ALLOW_FROM:-0.0.0.0/0}"
ENABLE_AMFI="${ENABLE_AMFI:-true}"
ENABLE_DOCS="${ENABLE_DOCS:-false}"
RUN_JOBS="${RUN_JOBS:-true}"
MACHINE="${MACHINE:-e2-standard-2}"
DB_TIER="${DB_TIER:-db-custom-2-7680}"
DB_AVAILABILITY="${DB_AVAILABILITY:-ZONAL}"
SQL_INSTANCE="${SQL_INSTANCE:-registry-pg}"
VM="${VM:-registry-vm}"
ADDRESS_NAME="${ADDRESS_NAME:-registry-ip}"
FW_API="registry-allow-api"
FW_SSH="registry-allow-iap-ssh"
NET_TAG="registry-web"
RANGE_NAME="google-managed-services-default"
NETWORK="${NETWORK:-default}"
APP_DIR="mf-document-registry"
STATE_DIR="${HOME}/.registry-deploy"
STATE_FILE="${STATE_DIR}/config.env"
CRED_FILE="${STATE_DIR}/credentials"
LOG_FILE="${STATE_DIR}/deploy.log"
COMPOSE_FILES="-f compose.yaml -f compose.prod.yaml -f compose.gcp.yaml -f compose.ip.yaml"
JOBS="amfi-master ppfas-factsheets 360-factsheets ppfas-offers ppfas-addenda sebi-drafts"

mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
touch "$LOG_FILE"

log()  { printf '\n\033[1m==> %s\033[0m\n' "$*" | tee -a "$LOG_FILE"; }
info() { printf '    %s\n' "$*" | tee -a "$LOG_FILE"; }
warn() { printf '\033[33m!!  %s\033[0m\n' "$*" | tee -a "$LOG_FILE"; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" | tee -a "$LOG_FILE" >&2; exit 1; }
trap 'printf "\n\033[31mFailed at line %s. Fix the cause and run the script again: it resumes safely.\033[0m\nLog: %s\n" "$LINENO" "$LOG_FILE" >&2' ERR

[ -f "$STATE_FILE" ] && . "$STATE_FILE"
[ -f "$CRED_FILE" ] && . "$CRED_FILE"
save_state() { printf '%s=%q\n' "$1" "$2" >> "$STATE_FILE"; chmod 600 "$STATE_FILE"; }
save_cred()  { printf '%s=%q\n' "$1" "$2" >> "$CRED_FILE";  chmod 600 "$CRED_FILE"; }

exists() { "$@" >/dev/null 2>&1; }
ssh_vm() { gcloud compute ssh "$VM" --zone "$ZONE" --tunnel-through-iap --quiet --command "$1" </dev/null; }

# ----------------------------------------------------------------------------------------------- destroy
if [ "${1:-}" = "--destroy" ]; then
  PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
  printf 'This deletes the VM, the database (and its data), the IP and the firewall rules in project %s.\nType "delete %s" to continue: ' "$PROJECT" "$PROJECT"
  read -r answer
  [ "$answer" = "delete $PROJECT" ] || die "Not confirmed. Nothing was deleted."
  exists gcloud compute instances describe "$VM" --zone "$ZONE" && gcloud compute instances delete "$VM" --zone "$ZONE" --quiet
  exists gcloud sql instances describe "$SQL_INSTANCE" && gcloud sql instances delete "$SQL_INSTANCE" --quiet
  exists gcloud compute addresses describe "$ADDRESS_NAME" --region "$REGION" && gcloud compute addresses delete "$ADDRESS_NAME" --region "$REGION" --quiet
  for rule in "$FW_API" "$FW_SSH"; do exists gcloud compute firewall-rules describe "$rule" && gcloud compute firewall-rules delete "$rule" --quiet; done
  info "Deleted. The private-networking range ($RANGE_NAME) was left in place because other services may use it."
  exit 0
fi

# ----------------------------------------------------------------------------------------------- preflight
log "0/12 Checking your setup"
command -v gcloud >/dev/null || die "gcloud not found. Run this script in Cloud Shell."
PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
[ -n "$PROJECT" ] && [ "$PROJECT" != "(unset)" ] || die "No project selected. Run: gcloud config set project YOUR_PROJECT_ID"
gcloud config set project "$PROJECT" >/dev/null 2>&1
ACCOUNT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n1)"
[ -n "$ACCOUNT" ] || die "Not signed in. Run: gcloud auth login"
info "Project: $PROJECT   Account: $ACCOUNT   Region/zone: $REGION / $ZONE"

if [ "${1:-}" = "--status" ]; then
  ip="$(gcloud compute addresses describe "$ADDRESS_NAME" --region "$REGION" --format='value(address)' 2>/dev/null || true)"
  info "API address: http://${ip:-unknown}$([ "$PUBLIC_PORT" = 80 ] || printf ':%s' "$PUBLIC_PORT")"
  info "Credentials: $CRED_FILE"
  exit 0
fi

if [ -z "${SCRAPER_CONTACT:-}" ]; then
  if [ -t 0 ]; then printf 'Contact email for publishers (shown in the User-Agent): '; read -r SCRAPER_CONTACT; fi
fi
[[ "${SCRAPER_CONTACT:-}" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || die "Set SCRAPER_CONTACT to a real email address."
[[ "$PUBLIC_PORT" =~ ^[0-9]+$ ]] && [ "$PUBLIC_PORT" -ge 1 ] && [ "$PUBLIC_PORT" -le 65535 ] || die "PUBLIC_PORT must be a port number."
[ "$PUBLIC_PORT" != 22 ] || die "Port 22 is reserved for SSH. Choose another port."

# Locate the project source before creating anything that costs money.
# Order: SOURCE_DIR, REPO_URL, the checkout this script lives in, a zip file, then the default GitHub repository.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_URL="${DEFAULT_REPO_URL:-https://github.com/pv2k3/mf-document-registry.git}"

# clone_repo URL: shallow clone into $WORK/repo. A public repository needs nothing. For a private one set
# GITHUB_TOKEN (read access to the repository), or paste a token when asked. The token is never printed or stored.
clone_repo() {
  local url="$1" branch="${REPO_BRANCH:-main}" token="${GITHUB_TOKEN:-}" auth
  auth="$url"; [ -n "$token" ] && auth="https://x-access-token:${token}@${url#https://}"
  git clone --depth 1 --branch "$branch" "$auth" "$WORK/repo" >/dev/null 2>&1 && return 0
  if [ -z "$token" ] && [ -t 0 ]; then
    printf '    Could not clone without a login. For a private repository paste a GitHub token (input hidden), or press Enter to cancel: '
    read -rs token; printf '\n'
    if [ -n "$token" ]; then
      rm -rf "$WORK/repo"
      git clone --depth 1 --branch "$branch" "https://x-access-token:${token}@${url#https://}" "$WORK/repo" >/dev/null 2>&1 && return 0
    fi
  fi
  return 1
}

log "1/12 Locating the project files"
if [ -n "${SOURCE_DIR:-}" ]; then
  SRC="$SOURCE_DIR"
elif [ -n "${REPO_URL:-}" ]; then
  clone_repo "$REPO_URL" || die "Could not clone $REPO_URL (check the address, branch REPO_BRANCH, and GITHUB_TOKEN for a private repository)."
  SRC="$WORK/repo/${REPO_SUBDIR:-}"
elif [ -f "$SCRIPT_DIR/../compose.yaml" ] && [ -f "$SCRIPT_DIR/../compose.ip.yaml" ]; then
  SRC="$(cd "$SCRIPT_DIR/.." && pwd)"            # running from a checkout of the repository
elif [ -n "${SOURCE_ZIP:-}" ] || [ -f ./registry.zip ] || [ -f "$HOME/registry.zip" ]; then
  ZIP="${SOURCE_ZIP:-}"
  [ -n "$ZIP" ] || { [ -f ./registry.zip ] && ZIP=./registry.zip || ZIP="$HOME/registry.zip"; }
  [ -f "$ZIP" ] || die "Zip not found: $ZIP"
  command -v unzip >/dev/null || die "unzip is missing in this shell."
  unzip -q "$ZIP" -d "$WORK/unzipped"
  SRC="$(dirname "$(find "$WORK/unzipped" -maxdepth 3 -name compose.yaml -print -quit)")"
else
  clone_repo "$DEFAULT_REPO_URL" || die "Could not download the project from $DEFAULT_REPO_URL. Check it is pushed and, if private, set GITHUB_TOKEN."
  SRC="$WORK/repo"
fi
[ -f "$SRC/compose.yaml" ] && [ -f "$SRC/compose.ip.yaml" ] && [ -f "$SRC/compose.gcp.yaml" ] || die "The project folder looks wrong or is out of date (compose.ip.yaml / compose.gcp.yaml missing): $SRC"
info "Using $SRC"

# ----------------------------------------------------------------------------------------------- generated secrets
if [ -z "${DB_PASSWORD:-}" ]; then DB_PASSWORD="$(openssl rand -hex 24)"; save_state DB_PASSWORD "$DB_PASSWORD"; fi
if [ -z "${API_KEY_SECRET:-}" ]; then API_KEY_SECRET="$(openssl rand -base64 48 | tr -d '\n')"; save_state API_KEY_SECRET "$API_KEY_SECRET"; fi

# ----------------------------------------------------------------------------------------------- cloud setup
log "2/12 Enabling Google Cloud services (about 1 minute)"
gcloud services enable compute.googleapis.com sqladmin.googleapis.com servicenetworking.googleapis.com \
  secretmanager.googleapis.com logging.googleapis.com monitoring.googleapis.com iap.googleapis.com

log "3/12 Private networking for the database"
exists gcloud compute networks describe "$NETWORK" || die "Network '$NETWORK' does not exist. Create it, or set NETWORK=your-network."
if ! exists gcloud compute addresses describe "$RANGE_NAME" --global; then
  gcloud compute addresses create "$RANGE_NAME" --global --purpose=VPC_PEERING --prefix-length=16 --network="$NETWORK"
fi
if ! gcloud services vpc-peerings list --network="$NETWORK" --format='value(peering)' 2>/dev/null | grep -q .; then
  gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com --ranges="$RANGE_NAME" --network="$NETWORK"
fi

log "4/12 Database: Cloud SQL PostgreSQL 17 (private IP, TLS required). First time this takes 10 to 15 minutes."
if ! exists gcloud sql instances describe "$SQL_INSTANCE"; then
  COMMON=(--database-version=POSTGRES_17 --edition=ENTERPRISE --tier="$DB_TIER" --region="$REGION" --network="$NETWORK"
          --no-assign-ip --ssl-mode=ENCRYPTED_ONLY --backup-start-time=21:00 --enable-point-in-time-recovery
          --availability-type="$DB_AVAILABILITY")
  if ! gcloud sql instances create "$SQL_INSTANCE" "${COMMON[@]}" --server-ca-mode=GOOGLE_MANAGED_CAS_CA; then
    warn "Retrying without --server-ca-mode (older gcloud). If the TLS check fails later, update gcloud."
    gcloud sql instances create "$SQL_INSTANCE" "${COMMON[@]}"
  fi
fi
exists gcloud sql databases describe registry --instance "$SQL_INSTANCE" || gcloud sql databases create registry --instance "$SQL_INSTANCE"
if gcloud sql users list --instance "$SQL_INSTANCE" --format='value(name)' | grep -qx registry; then
  gcloud sql users set-password registry --instance "$SQL_INSTANCE" --password "$DB_PASSWORD" >/dev/null
else
  gcloud sql users create registry --instance "$SQL_INSTANCE" --password "$DB_PASSWORD"
fi
DB_IP="$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(ipAddresses[0].ipAddress)')"
# Private-network instances list their certificate host name under dnsNames (connectionType PRIVATE_SERVICES_ACCESS).
DB_DNS="$(gcloud sql instances describe "$SQL_INSTANCE" --format=json 2>/dev/null | python3 -c '
import sys, json
d = json.load(sys.stdin)
names = d.get("dnsNames") or []
pick = next((n.get("name") for n in names if n.get("connectionType") == "PRIVATE_SERVICES_ACCESS"), None) \
    or (names[0].get("name") if names else None) or d.get("dnsName") or ""
print(pick)   # keep the trailing dot: the certificate spells the name with it, and clients compare exactly
' 2>/dev/null || true)"
DB_HOST="${DB_DNS:-$DB_IP}"
case "$DB_HOST" in *.) DB_HOST_ALT="${DB_HOST%.}";; *[!0-9.]*) DB_HOST_ALT="${DB_HOST}.";; *) DB_HOST_ALT="";; esac   # the same name written the other way
gcloud sql instances describe "$SQL_INSTANCE" --format='value(serverCaCert.cert)' > "$WORK/server-ca.pem"
[ -s "$WORK/server-ca.pem" ] || die "Could not read the database CA certificate."
info "Database host used by the app: $DB_HOST"

log "5/12 Reserving a fixed public IP"
exists gcloud compute addresses describe "$ADDRESS_NAME" --region "$REGION" || gcloud compute addresses create "$ADDRESS_NAME" --region "$REGION"
IP="$(gcloud compute addresses describe "$ADDRESS_NAME" --region "$REGION" --format='value(address)')"
BASE_URL="http://${IP}$([ "$PUBLIC_PORT" = 80 ] || printf ':%s' "$PUBLIC_PORT")"
info "Public address: $BASE_URL"

log "6/12 Firewall: only port $PUBLIC_PORT is open to the internet (from: $ALLOW_FROM); SSH only through Google's secure tunnel"
if exists gcloud compute firewall-rules describe "$FW_API"; then
  gcloud compute firewall-rules update "$FW_API" --allow "tcp:${PUBLIC_PORT}" --source-ranges "$ALLOW_FROM" >/dev/null
else
  gcloud compute firewall-rules create "$FW_API" --network "$NETWORK" --direction INGRESS --allow "tcp:${PUBLIC_PORT}" \
    --target-tags "$NET_TAG" --source-ranges "$ALLOW_FROM" >/dev/null
fi
exists gcloud compute firewall-rules describe "$FW_SSH" || gcloud compute firewall-rules create "$FW_SSH" --network "$NETWORK" \
  --direction INGRESS --allow tcp:22 --target-tags "$NET_TAG" --source-ranges 35.235.240.0/20 >/dev/null
if [ "$ALLOW_FROM" = "0.0.0.0/0" ]; then
  warn "The API is open to the whole internet over plain HTTP. Anyone on the network path can read API keys."
  warn "Restrict it later with: ALLOW_FROM=<your-ip>/32 bash $0   (or add HTTPS with a domain)"
fi

log "7/12 Creating the VM"
if ! exists gcloud compute instances describe "$VM" --zone "$ZONE"; then
  gcloud compute instances create "$VM" --zone "$ZONE" --machine-type "$MACHINE" --network "$NETWORK" \
    --image-family debian-12 --image-project debian-cloud --boot-disk-size 30GB --boot-disk-type pd-balanced \
    --address "$ADDRESS_NAME" --tags "$NET_TAG" --scopes cloud-platform >/dev/null
fi
info "Waiting for the VM to accept SSH (up to 5 minutes)..."
ready=""
for _ in $(seq 1 30); do
  if ssh_vm true >/dev/null 2>&1; then ready=1; break; fi
  sleep 10
done
[ -n "$ready" ] || die "The VM did not accept SSH in time. Run the script again in a minute."

# ----------------------------------------------------------------------------------------------- app on the VM
log "8/12 Preparing files to send to the VM"
tar -czf "$WORK/src.tgz" --exclude=node_modules --exclude=.git --exclude=.env --exclude=certs -C "$SRC" .
{
  printf 'APP_ENV=production\n'
  printf 'DATABASE_URL="postgresql://registry:%s@%s:5432/registry?sslmode=require&sslaccept=strict&sslcert=/certs/server-ca.pem"\n' "$DB_PASSWORD" "$DB_HOST"
  printf 'API_KEY_SECRET="%s"\n' "$API_KEY_SECRET"
  printf 'SCRAPER_CONTACT="%s"\n' "$SCRAPER_CONTACT"
  printf 'ENABLE_AMFI=%s\n' "$ENABLE_AMFI"
  printf 'ENABLE_SWAGGER_AUTH=false\nENABLE_DOCS=%s\n' "$ENABLE_DOCS"
  printf 'PUBLIC_PORT=%s\n' "$PUBLIC_PORT"
  printf 'DB_HOST="%s"\nDB_HOST_ALT="%s"\nDB_HOST_IP="%s"\nDB_PASSWORD="%s"\n' "$DB_HOST" "$DB_HOST_ALT" "$DB_IP" "$DB_PASSWORD"
} > "$WORK/registry.env"
chmod 600 "$WORK/registry.env"
gcloud compute scp "$WORK/src.tgz" "$WORK/server-ca.pem" "$WORK/registry.env" "${VM}:~" --zone "$ZONE" --tunnel-through-iap --quiet

cat > "$WORK/bootstrap.sh" <<'REMOTE'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
echo "[vm] installing Docker and tools"
if ! command -v docker >/dev/null 2>&1; then
  sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin >/dev/null
fi
command -v psql >/dev/null 2>&1 || sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-client >/dev/null
if [ ! -f /etc/docker/daemon.json ]; then
  echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}' | sudo tee /etc/docker/daemon.json >/dev/null
  sudo systemctl restart docker
fi
sudo docker compose version >/dev/null

echo "[vm] unpacking the application"
mkdir -p "$HOME/mf-document-registry/certs"
tar -xzf "$HOME/src.tgz" -C "$HOME/mf-document-registry"
mv -f "$HOME/server-ca.pem" "$HOME/mf-document-registry/certs/server-ca.pem"
mv -f "$HOME/registry.env" "$HOME/mf-document-registry/.env"
chmod 600 "$HOME/mf-document-registry/.env"
rm -f "$HOME/src.tgz"
cd "$HOME/mf-document-registry"

echo "[vm] checking that the database certificate verifies (strict TLS)"
set -a; . ./.env; set +a
tls_check() {
  PGPASSWORD="$DB_PASSWORD" psql "host=$1 port=5432 dbname=registry user=registry sslmode=verify-full sslrootcert=certs/server-ca.pem connect_timeout=15" -tAc 'select 1' >/dev/null 2>/tmp/tlscheck.log
}
is_ip() { [[ "$1" =~ ^[0-9.]+$ ]]; }
# The database certificate is valid for a host NAME, not for its IP. Cloud DNS is not used: the name is pinned to the
# database's private IP in this VM's hosts file, and compose.gcp.yaml gives the containers the same mapping.
pin_host() {
  local tmp; tmp="$(mktemp)"
  grep -v -E "[[:space:]]$1\$" /etc/hosts > "$tmp" || true    # drop any older line for this name
  echo "$2 $1" >> "$tmp"
  sudo tee /etc/hosts < "$tmp" >/dev/null                      # written in place, so it also works where /etc/hosts is a mount
  rm -f "$tmp"
}
# Cloud SQL writes the name with a trailing dot ("x.sql-psa.goog."). Clients compare the name exactly, so the dot matters,
# and resolvers match the exact spelling too. Pin the name in both spellings.
other_form() { case "$1" in *.) printf '%s' "${1%.}";; *) printf '%s.' "$1";; esac; }
pin_both() { pin_host "$1" "$2"; pin_host "$(other_form "$1")" "$2"; }
is_ip "$DB_HOST" || pin_both "$DB_HOST" "$DB_HOST_IP"
if ! tls_check "$DB_HOST"; then
  # If the certificate spells the name differently (for example with the trailing dot), use exactly that spelling.
  # Verification stays strict (same CA, full host name check); only how the name reaches the database changes.
  ALT="$(sed -n 's/.*server certificate for "\([^"]*\)" does not match host name.*/\1/p' /tmp/tlscheck.log | head -n1)"
  if [ -n "$ALT" ] && ! is_ip "$ALT" && [ -n "${DB_HOST_IP:-}" ] && pin_both "$ALT" "$DB_HOST_IP" && tls_check "$ALT"; then
    echo "[vm] using the database host name exactly as its certificate spells it: $ALT"
    sed -i "s|@$DB_HOST:5432|@$ALT:5432|; s|^DB_HOST=.*|DB_HOST=\"$ALT\"|; s|^DB_HOST_ALT=.*|DB_HOST_ALT=\"$(other_form "$ALT")\"|" .env
    DB_HOST="$ALT"
  else
    echo "[vm] TLS CHECK FAILED:"; cat /tmp/tlscheck.log
    echo "[vm] Typical causes: the certificate host name could not be determined, or the VM cannot reach the database at $DB_HOST_IP:5432."
    exit 42
  fi
fi
echo "[vm] database TLS verified (host: $DB_HOST)"

echo "[vm] building and starting (first run takes a few minutes)"
DC="sudo docker compose -f compose.yaml -f compose.prod.yaml -f compose.gcp.yaml -f compose.ip.yaml"
if ! $DC up -d --build --wait; then
  echo
  echo "[vm] ===== START FAILED. Container states ====="
  $DC ps -a || true
  echo "[vm] ===== Database setup (migrations and seed) log ====="
  $DC logs --no-color --tail 60 setup || true
  echo "[vm] ===== API and worker log ====="
  $DC logs --no-color --tail 30 api worker || true
  exit 43
fi
$DC ps
REMOTE

log "9/12 Installing Docker and starting the application on the VM (several minutes the first time)"
gcloud compute ssh "$VM" --zone "$ZONE" --tunnel-through-iap --quiet --command "bash -s" < "$WORK/bootstrap.sh" \
  || { rc=$?
       [ "$rc" = 42 ] && die "Database TLS check failed (details above). Nothing was started."
       [ "$rc" = 43 ] && die "The application did not start. The setup and container logs are printed above; the reason is in the setup log."
       die "Starting the application failed (exit $rc). See the output above."; }

# ----------------------------------------------------------------------------------------------- keys, data, tests
vm_api() {   # vm_api METHOD PATH [JSON_BODY]  -> runs curl on the VM, so it works whatever the firewall allows
  local cmd="curl -sS -X $1 http://127.0.0.1:${PUBLIC_PORT}$2 -H 'authorization: Bearer ${ADMIN_TOKEN}'"
  [ -n "${3:-}" ] && cmd+=" -H 'content-type: application/json' -d '$3'"
  ssh_vm "$cmd"
}
json_get() { python3 -c 'import sys,json; d=json.load(sys.stdin); print(eval("d"+sys.argv[1]))' "$1" 2>/dev/null; }

log "10/12 Checking that the API is ready"
ok=""
for _ in $(seq 1 30); do
  if ssh_vm "curl -fsS http://127.0.0.1:${PUBLIC_PORT}/readyz" 2>/dev/null | grep -q '"ready"'; then ok=1; break; fi
  sleep 5
done
[ -n "$ok" ] || die "The API did not become ready. On the VM run: sudo docker compose logs api worker"
info "API is ready"

log "11/12 Creating API keys"
if [ -z "${ADMIN_TOKEN:-}" ]; then
  out="$(ssh_vm "cd mf-document-registry && sudo docker compose ${COMPOSE_FILES} exec -T api node scripts/create-admin.ts" | tail -n1)"
  ADMIN_TOKEN="$(printf '%s' "$out" | json_get "['token']")"
  [[ "$ADMIN_TOKEN" == mfk_* ]] || die "Could not create the admin key. Output: $out"
  save_cred ADMIN_TOKEN "$ADMIN_TOKEN"
  info "Admin key created."
else
  info "Admin key already exists in $CRED_FILE"
fi
if [ -z "${READ_TOKEN:-}" ]; then
  out="$(vm_api POST /v1/admin/clients '{"name":"default-reader","scope":"read","rateLimit":600}')"
  READ_TOKEN="$(printf '%s' "$out" | json_get "['token']")"
  [[ "$READ_TOKEN" == mfk_* ]] || die "Could not create the read key. Output: $out"
  save_cred READ_TOKEN "$READ_TOKEN"
  info "Read key created (600 requests per minute)."
else
  info "Read key already exists in $CRED_FILE"
fi

if [ "$RUN_JOBS" = "true" ]; then
  log "12/12 Loading data from the publishers (a few minutes). Each source must return items."
  for job in $JOBS; do
    [ "$job" = amfi-master ] && [ "$ENABLE_AMFI" != "true" ] && continue
    run="$(vm_api POST "/v1/admin/jobs/${job}/run" | json_get "['id']")"
    [ -n "$run" ] || { warn "Could not queue $job"; continue; }
    status=""
    for _ in $(seq 1 120); do
      status="$(vm_api GET "/v1/admin/job-runs?limit=50" | python3 -c 'import sys,json; r=[i for i in json.load(sys.stdin)["items"] if i["id"]==sys.argv[1]]; print(r[0]["status"]+" found="+str(r[0]["found"])+" failed="+str(r[0]["failed"]) if r else "UNKNOWN")' "$run" 2>/dev/null || echo UNKNOWN)"
      case "$status" in SUCCEEDED*|PARTIAL*|FAILED*) break;; esac
      sleep 10
    done
    info "$job: $status"
    case "$status" in FAILED*) warn "$job failed. See: sudo docker compose logs worker  (on the VM)";; esac
  done
else
  log "12/12 Skipping the data load (RUN_JOBS=false)"
fi

if [ "$ALLOW_FROM" = "0.0.0.0/0" ] && command -v node >/dev/null 2>&1 && [ -f "$SRC/scripts/smoke-live.mjs" ]; then
  log "Running the automated checks from here"
  (cd "$SRC" && BASE_URL="$BASE_URL" READ_TOKEN="$READ_TOKEN" ADMIN_TOKEN="$ADMIN_TOKEN" EXPECT_ENV=production JOB_TIMEOUT_S=900 node scripts/smoke-live.mjs) \
    || warn "Some checks failed. Read the lines above marked FAIL."
else
  info "Skipping the outside smoke test (the port is restricted or node is missing). The API readiness was checked from the VM."
fi

cat <<DONE

==========================================================================================
 Deployed.
   API address : $BASE_URL
   Health      : $BASE_URL/readyz
   Admin key   : stored in $CRED_FILE  (ADMIN_TOKEN, shown once at creation; keep it secret)
   Read key    : stored in $CRED_FILE  (READ_TOKEN)

 Try it:
   source $CRED_FILE
   curl -H "authorization: Bearer \$READ_TOKEN" "$BASE_URL/v1/schemes/search?q=hdfc%20flexi"
   curl -H "authorization: Bearer \$READ_TOKEN" "$BASE_URL/v1/status"

 Next:
   * Restrict who can reach the port:   ALLOW_FROM=<your-ip>/32 bash $0
   * Plain HTTP exposes API keys. Add HTTPS when you have a domain (see DEPLOY_GCP.md).
   * Update later: upload a new registry.zip and run this script again (data and keys are kept).
   * Delete everything:  bash $0 --destroy
==========================================================================================
DONE
