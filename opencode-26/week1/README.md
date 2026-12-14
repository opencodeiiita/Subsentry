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

The backend uses [Vitest](https://vitest.dev/) and [Supertest](https://github.com/ladjs/supertest). Tests import `src/app.js` directly, so they need no MongoDB connection and no `.env` file.

```bash
cd opencode-26/week1/server
npm install
npm test            # single run
npm run test:watch  # re-run on file changes
```

Tests live in `server/tests/` and match `*.test.js`.

### Continuous integration

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs on every pull request and on pushes to `main` that touch `opencode-26/week1/`:

| Job | Steps |
| --- | --- |
| Client | `npm install` → `npm run lint` → `npx tsc --noEmit` → `npm run build` |
| Server | `npm install` → `npm test` |

Run the same checks locally before opening a PR:

```bash
cd opencode-26/week1/client
npm run lint && npx tsc --noEmit && npm run build
```

> Lockfiles are gitignored in this repo, so CI uses `npm install` rather than `npm ci`. CI builds the client with a dummy Clerk publishable key (set in the workflow), so no secrets are needed.
