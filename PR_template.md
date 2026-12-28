# Contributing & Pull Request Template — SubSentry

Thanks for your interest in contributing to **SubSentry** 🚀  
This project is part of **GeekHaven OpenCode'26** and all active work lives inside `opencode-26/Jan-phase/` (`opencode-26/Dec-phase/` is completed).

---

## 📋 Pull Request Template (Required Format)

Copy and fill out this exact structure when opening a Pull Request (`.github/pull_request_template.md` also pre-fills this on GitHub):

```markdown
Issue : #<Issue_Number>

## What Changed
<!-- Briefly describe your changes and which files in `opencode-26/Jan-phase/` were modified -->

## Screenshots / GIFs (Required for UI PRs)
<!-- Paste screenshots or screen recording here -->

## Test Evidence (Required for Backend / Security PRs)
<!-- Paste test output or verification steps here -->

## Checklist
- [ ] Line 1 follows the exact format `Issue : #<number>` (with spaces around `:`)
- [ ] Only files related to this issue were modified (inside `opencode-26/Jan-phase/`, not `opencode-26/Dec-phase/` or `opencode-25/`)
- [ ] All CI checks pass (`lint`, `typecheck`, `test`, `build`)
- [ ] No sensitive data or `.env` files are committed

### AI Usage (Check what applies)
- [ ] No AI was used
- [ ] Used AI only for commands, syntax, or debugging
- [ ] Used AI for most of the work
```

---

## 🧩 Contribution Workflow

1. Wait for an issue to be **officially announced on Discord** before participating
2. Read the full issue description, edge cases, and acceptance criteria carefully
3. Fork the repository to your GitHub account
4. Create a feature branch in your fork:

   ```bash
   git checkout -b feature/short-description
   ```

5. Make your changes locally inside `opencode-26/Jan-phase/`
6. Commit with a clear message
7. Open a Pull Request to the **`main`** branch starting with `Issue : #<Issue_Number>`

---

## ✅ Contribution Rules

- **One PR = One Issue**
- **Line 1 of every PR must be:** `Issue : #<Issue_Number>` (with spaces around `:`)
- Do **NOT** commit directly to `main`
- Do **NOT** modify archived folders under `opencode-25/`
- Keep PRs small and focused
- Add screenshots or screen recordings for UI changes
- Add test output or verification evidence for backend/security changes
- Follow existing project structure and code style

PRs that do not follow these rules may be requested to change or closed.

---

## 🏷️ Issue Labels Explained

- `competitive` – Open to multiple simultaneous PRs within the posted submission window; the cleanest, best-tested implementation wins
- `open-for-all` – Repeatable batches where contributors target a distinct, non-overlapping scope without claiming first
- `good first issue` – Beginner-friendly tasks with isolated scope (paired with `open-for-all`)
- `skilled` – Intermediate full-stack, testing, or DevOps tasks
- `expert` – Advanced security, distributed-state, or architecture tasks
- `frontend` – UI, components, styles
- `backend` – APIs, database, logic
- `dashboard` – Analytics and widgets
- `documentation` – Docs-only improvements
- `OpenCode` – Official OpenCode issues

---

## 🧪 Local Development Tips

### Frontend

```bash
cd opencode-26/Jan-phase/client
npm run dev
```

### Backend

```bash
cd opencode-26/Jan-phase/server
npm run dev
```

Make sure both servers are running when working on full-stack features.

---

## 🔍 Code Quality Guidelines

- Use meaningful variable and function names
- Avoid large files; refactor into smaller components/modules
- Handle errors gracefully
- Avoid committing commented-out code

---

## 📌 Pre-Submission Checklist

Before opening a Pull Request, make sure:

- [ ] Line 1 follows the exact format `Issue : #<number>` (with spaces around `:`)
- [ ] Your PR addresses **only one issue**
- [ ] Code builds and runs locally without errors (`lint`, `typecheck`, `test`, `build`)
- [ ] No console errors or warnings
- [ ] UI changes include screenshots or screen recordings
- [ ] API changes are tested with valid & invalid/edge-case data
- [ ] Commit messages follow the project convention
- [ ] No sensitive data or `.env` files committed
- [ ] PR title and description are clear

---

## 🛠️ Branch Naming Convention

Use clear and consistent branch names:

```text
feature/add-subscription-form
fix/api-validation-error
docs/update-readme
```

---

## 📝 Commit Message Guidelines

Use short, meaningful commit messages:

```text
feat: add subscription form UI
fix: handle invalid subscription id
refactor: extract api service layer
docs: update contributing guide
```

---

## 🚫 What NOT to Do

- Do not push directly to `main`
- Do not open large PRs touching multiple issues
- Do not submit incomplete or broken code
- Do not copy code without understanding it
- Do not comment to claim issues before they are announced on Discord

---

## 🧪 Testing Expectations

- Ensure frontend pages load without errors
- Ensure APIs work with valid and invalid inputs
- Manually test your feature and run automated tests before submitting your PR

---

## 🎯 Definition of Done

An issue is considered **done** when:

- Feature works as described and all acceptance criteria are met
- Code is clean and readable
- All CI checks pass with no console errors
- PR is reviewed and merged

---

## 🤝 Need Help?

- Ask questions in `#subsentry` on Discord or in the issue thread
- Be respectful and collaborative
- Maintainers will try to respond within 24 hours

---

## ❤️ Community Guidelines

- Be respectful to all contributors
- Help others if you can
- Feedback should be constructive

We are here to learn and build together. Happy contributing 💙
