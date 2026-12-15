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

## Automated Testing

The backend uses Vitest and Supertest for API testing.

From the week1 directory:

    cd server
    npm ci
    npm test

To run tests in watch mode:

    npm run test:watch

The baseline smoke test verifies that GET / returns
HTTP 200 and the expected API response without
requiring a live MongoDB connection.

## Continuous Integration

GitHub Actions runs separate client and server jobs
on pull requests and pushes to main.

Client checks:
- Dependency installation
- ESLint
- TypeScript type checking
- Production build

Server checks:
- Dependency installation
- Automated API tests

The CI build uses a dummy Clerk publishable key
without requiring real authentication credentials.
