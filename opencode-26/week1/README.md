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

## Testing & CI Checks

### Backend Tests (`server/`)

```bash
cd opencode-26/week1/server
npm test          # Run Vitest test suite once
npm run test:watch # Run Vitest in watch mode
```

### Frontend Checks (`client/`)

```bash
cd opencode-26/week1/client
npm run lint
npx tsc --noEmit
npm run build
```

> CI runs these checks automatically on pushes and pull requests to `main` via [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml).
