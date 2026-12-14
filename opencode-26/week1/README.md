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

### Backend tests

From the repository root, use Node.js 24 and npm:

```bash
cd opencode-26/week1/server
npm install
npm test
```

Run `npm run test:watch` to rerun tests as you edit files. Press `q` to quit.

The smoke test uses Supertest to call `GET /` on the Express app exported by
`src/app.js`. It checks for HTTP 200 and `SubSentry API running`. No running
server, MongoDB instance, or `.env` file is needed.

### Continuous integration

Pull requests and pushes to `main` run separate client and server jobs. The
client job checks lint, TypeScript, and the production build with a dummy Clerk
publishable key. The server job runs `npm test`. Since the repository ignores
npm lockfiles, each job generates a missing lockfile before running `npm ci`.
