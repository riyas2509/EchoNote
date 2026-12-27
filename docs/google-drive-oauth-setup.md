# Google Drive OAuth production setup

EchoNote's Google Drive integration uses a browser callback route on the production frontend and a server-side OAuth exchange on Cloud Run.

## Required production configuration

| Variable | Storage | Purpose |
|---|---|---|
| `GOOGLE_DRIVE_OAUTH_CLIENT_ID` | Secret Manager | Google OAuth Web Client ID |
| `GOOGLE_DRIVE_OAUTH_CLIENT_SECRET` | Secret Manager | Google OAuth Web Client secret |
| `GOOGLE_DRIVE_OAUTH_STATE_SECRET` | Secret Manager | Separate 256-bit HMAC secret for signed, single-use OAuth state |
| `GOOGLE_DRIVE_OAUTH_REDIRECT_URI` | Cloud Run ordinary env | Exact frontend callback URL |
| `INTEGRATION_ENCRYPTION_KEY` | Secret Manager | Encrypts stored refresh tokens and integration secrets |

The production callback URI is:

`https://echonote-25.vercel.app/app/integrations/google-drive/callback`

Register that exact URI in the Google OAuth Web Client's **Authorized redirect URIs**. Do not register the Cloud Run API URL; the React callback page receives the OAuth code and state, then exchanges them through the authenticated API.

## Provision secrets

1. Configure the Google OAuth consent screen and create a Web application OAuth client in Google Cloud Console.
2. Add the callback URI above to its Authorized redirect URIs.
3. From an authenticated terminal with project `echonote-2509` selected, run:

   `bash scripts/setup-google-drive-oauth-secrets.sh`

4. Enter the client ID and client secret when prompted. The script generates the separate state-signing secret, stores all three values in Secret Manager, and grants the Cloud Run service account access. It does not deploy or change traffic.
5. Deploy through `scripts/deploy-cloud-run.sh`. Its preflight now refuses to deploy if any of the three required Drive OAuth secrets are absent, and the deployment maps them into Cloud Run.

Never paste OAuth client secrets or state-signing keys into chat, source files, Vercel variables, or ordinary shell command arguments.

## Verification after deployment

- The API's Google Drive status endpoint must stop returning `GOOGLE_DRIVE_OAUTH_UNCONFIGURED`.
- Connect from the production UI as an authenticated user.
- Confirm Google returns to `/app/integrations/google-drive/callback`.
- Confirm the frontend callback exchanges the code/state successfully and the API stores only encrypted refresh-token material.
- Confirm the connection appears only for the initiating user and authorized organization.
- Test cancellation, expired/replayed state, wrong-user callback, inactive membership, and token refresh.

A successful health check or a configured OAuth client alone does not prove the end-to-end connection works.
