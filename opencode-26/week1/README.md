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

---

## Tests & CI

### Backend tests (`server/`)

```bash
cd opencode-26/week1/server
npm install
npm test            # run once (Vitest + Supertest)
npm run test:watch  # re-run on file changes
```

Tests live in `server/tests/` and import `src/app.js` directly, so they need **no MongoDB, Clerk or Google credentials**.

### Continuous integration

`.github/workflows/ci.yml` runs on every pull request and push to `main` that touches `opencode-26/week1/`:

| Job | Steps |
|-----|-------|
| `client` | install, `npm run lint`, `npx tsc --noEmit`, `npm run build` (Clerk placeholder keys when secrets are unavailable, e.g. on fork PRs) |
| `server` | install, `npm test` |

Run the same checks locally before opening a PR.
