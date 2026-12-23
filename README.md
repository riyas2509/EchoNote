# EchoNote

EchoNote is an AI-powered audio intelligence and collaboration platform. Its application includes a React/Vite client, an Express/TypeScript API server, a background worker, Firebase-backed application data, and integrations for audio processing and enterprise workflows.

## Requirements

- Node.js 22
- npm (the repository commits `package-lock.json`)
- Bun is used by the GitHub Actions workflow for TypeScript checks, builds, and the aggregate test runner.
- Docker is required for the container validation workflow.
- Firebase CLI is required for local Firebase emulators.

## Local development

1. Install the exact dependency tree from the committed npm lockfile:

   ```bash
   npm ci
   ```

2. Create a local environment file from the documented variable names:

   ```bash
   cp .env.example .env.local
   ```

   Review every value before starting the application. The example contains placeholders and production-oriented examples; do not use placeholder values as real credentials. Keep secrets out of source control.

3. Start the local Firebase Auth, Firestore, and Storage emulators in a separate terminal:

   ```bash
   npm run emulators
   ```

4. Start the application server:

   ```bash
   npm run dev
   ```

   The development server entry point is `server.ts`. Configure the local Firebase emulator and required service variables in `.env.local` for the workflows you intend to exercise.

## Validation commands

```bash
npm run lint
npm run build
npm test
```

- `npm run lint` runs the TypeScript compiler with no emit.
- `npm run build` builds the Vite client and bundles the API server and worker.
- `npm test` runs the repository's aggregate hermetic regression suite.
- Emulator-dependent and live-provider suites are documented separately by the test runner and require their corresponding services.

## Container

The repository Dockerfile builds the client and server bundles, installs production dependencies, includes FFmpeg/FFprobe and Chromium runtime dependencies, and runs the API server as the non-root `node` user.

The GitHub Actions container-validation workflow builds and starts a synthetic test container. This is CI validation only; it is not a production deployment or proof that live Firebase, Razorpay, Cloud Tasks, Secret Manager, Cloud Run, or Vercel configuration is correct.

## Deployment and production operations

Deployment configuration and scripts are maintained in the repository. Before deploying, verify the target environment, project IDs, service account permissions, secrets, database and storage resources, indexes, worker/queue configuration, frontend API URL, CORS origins, and rollback plan against the live environment.

Never deploy a staging image or configuration to production. Use the environment-specific build configuration and verify the resulting service after deployment. A successful local build or CI run alone does not establish production readiness.

## Security

- Never commit credentials, API keys, OAuth client secrets, or production environment files.
- Use Secret Manager or the target platform's secret facility for server-side secrets.
- Treat Firebase client configuration as public configuration, not as a secret boundary; enforce access through server authorization and Firebase Security Rules.
- Review organization membership, project access, billing ownership, and tenant isolation when changing protected routes.
