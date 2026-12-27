#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="echonote-2509"
SERVICE_ACCOUNT="200551109142-compute@developer.gserviceaccount.com"
REDIRECT_URI="https://echonote-25.vercel.app/app/integrations/google-drive/callback"

CLIENT_ID_SECRET="echonote-google-drive-oauth-client-id"
CLIENT_SECRET_SECRET="echonote-google-drive-oauth-client-secret"
STATE_SECRET_SECRET="echonote-google-drive-oauth-state-secret"

if ! command -v gcloud >/dev/null 2>&1; then
  echo "ERROR: gcloud CLI is required." >&2
  exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
  echo "ERROR: openssl is required to generate the OAuth state-signing secret." >&2
  exit 1
fi

ACTIVE_PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
if [[ "$ACTIVE_PROJECT" != "$PROJECT_ID" ]]; then
  echo "ERROR: Active gcloud project must be $PROJECT_ID (current: ${ACTIVE_PROJECT:-unset})." >&2
  exit 1
fi

echo "Google Drive OAuth callback URI to register in the Google OAuth client:"
echo "  $REDIRECT_URI"
echo
read -r -p "Google OAuth Web Client ID: " CLIENT_ID
if [[ -z "$CLIENT_ID" ]]; then
  echo "ERROR: OAuth client ID is required." >&2
  exit 1
fi
read -r -s -p "Google OAuth Web Client Secret: " CLIENT_SECRET
echo
if [[ -z "$CLIENT_SECRET" ]]; then
  echo "ERROR: OAuth client secret is required." >&2
  exit 1
fi
STATE_SECRET="$(openssl rand -hex 32)"

ensure_secret() {
  local name="$1"
  if ! gcloud secrets describe "$name" --project="$PROJECT_ID" >/dev/null 2>&1; then
    gcloud secrets create "$name" --replication-policy=automatic --project="$PROJECT_ID" >/dev/null
  fi
  gcloud secrets add-iam-policy-binding "$name" \
    --project="$PROJECT_ID" \
    --member="serviceAccount:$SERVICE_ACCOUNT" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
}

add_version() {
  local name="$1"
  local value="$2"
  printf '%s' "$value" | gcloud secrets versions add "$name" --project="$PROJECT_ID" --data-file=- >/dev/null
}

ensure_secret "$CLIENT_ID_SECRET"
ensure_secret "$CLIENT_SECRET_SECRET"
ensure_secret "$STATE_SECRET_SECRET"

add_version "$CLIENT_ID_SECRET" "$CLIENT_ID"
add_version "$CLIENT_SECRET_SECRET" "$CLIENT_SECRET"
add_version "$STATE_SECRET_SECRET" "$STATE_SECRET"

unset CLIENT_ID CLIENT_SECRET STATE_SECRET

echo
echo "Google Drive OAuth secrets are stored in Secret Manager and access is granted to the Cloud Run service account."
echo "No Cloud Run deployment or traffic change was performed."
echo "Next: ensure the OAuth consent screen is configured, add the callback URI above to the OAuth Web Client's Authorized redirect URIs, then deploy using scripts/deploy-cloud-run.sh."
