# OpenCode'26 — Week 1 (Audit, CI & Auth Security)

This is the active **OpenCode'26** starting workspace for SubSentry, initialized from the previous season's Week 6 baseline.

> Previous season snapshots remain archived under `opencode-25/` for reference. All OpenCode'26 contributions should target `opencode-26/week1/`.

---

## Week 1 Goal

Establish automated CI and backend test coverage, then harden authentication, token encryption, and API middleware before expanding features.

See the open GitHub issues for current tasks and [`PR_template.md`](../../PR_template.md) for the required PR format.

---

## Structure

- `client/` — Next.js 16 (App Router) + Clerk + Tailwind CSS 4 frontend
- `server/` — Node.js (ESM) + Express + Mongoose + Gmail API backend

---

## Run Locally

### Frontend (`client/`)

```bash
cd opencode-26/week1/client
npm install
cp envExample .env.local
npm run dev
```

### Backend (`server/`)

```bash
cd opencode-26/week1/server
npm install
cp envExample .env
npm run dev
```

> Fill in `MONGO_URI`, `CLERK_SECRET_KEY`, `TOKEN_ENCRYPTION_KEY`, and Google OAuth credentials in `.env` before starting the server.

## Automated Checks

Use Node.js 24 and the committed lockfiles for reproducible installs.

### Backend tests

```bash
cd opencode-26/week1/server
npm ci
npm test
```

`npm test` runs Vitest once and exits. Use `npm run test:watch` during development.
The Supertest smoke tests import the Express app from `src/app.js`, rather than
starting `src/server.js`. They need no `.env`, MongoDB instance, Clerk credentials,
or Gmail credentials. A MongoDB connection attempt fails the health tests.

### Frontend checks

```bash
cd opencode-26/week1/client
npm ci
npm run lint
npx --no-install tsc --noEmit
npm run build
```

For local builds, configure your Clerk publishable key in `.env.local`. The CI
workflow generates a nonfunctional public test placeholder for the build only;
it cannot authenticate users and requires no repository secrets.

### GitHub Actions

`.github/workflows/ci.yml` runs separate client and server jobs for pull requests
and pushes to `main` that change the active Week 1 workspace or the workflow.
The client job checks lint, TypeScript, and the production build. The server job
runs the database-independent tests. Dependency caches use each app's lockfile.
