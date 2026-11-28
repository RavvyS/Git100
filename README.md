# Git100 — 365-Day Hybrid GitHub Streak Engine

Maintain a genuine **365-day GitHub contribution streak** connected to any real output project repository.

## How the Hybrid Engine Works

1. **Tier 0 — Smart Activity Check (`src/github.mjs` + `src/date.mjs`)**
   Queries GitHub's GraphQL `contributionsCollection` in your local timezone (`Asia/Colombo`, `UTC+05:30`). If you already committed, opened a PR, or reviewed code in *any* repository today, Git100 skips completely.
2. **Tier 1 — CI-Gated Milestone PR Queue (`src/engine.mjs`)**
   If zero contributions exist by evening (`22:17 UTC+05:30`, with an idempotent backup run at `23:02 UTC+05:30`—both aligned on the exact same UTC calendar date), Git100 finds the next open PR labeled `git100-ready`, verifies all CI checks are green, and **squash-merges** it onto `main` using your verified GitHub account so **today's** contribution square lights up. Alerts you whenever fewer than 5 queued PRs remain.
3. **Tier 2 — Autonomous AI Task Runner (`src/ai-runner.mjs`)**
   Only if the PR queue is empty (or blocked on CI) and `aiRunner.enabled` is turned on: picks the next scoped task from `roadmap/backlog.json`, generates bounded file edits (protecting `.git/`, `.env`, and `.github/workflows/`), runs your project's real `testCommand`, and rolls back atomically if tests fail.
4. **Tier 3 — Urgent Multi-Channel Alerts (`src/notifier.mjs`)**
   Sends notifications via **ntfy.sh**, **Telegram**, **Discord/Slack webhooks**, and native **macOS Notification Center** if nothing could be safely shipped.

---

## Attaching Your Real Output Project Later

Whenever your target project repo is ready:

```bash
node ./bin/git100.mjs init-target /path/to/your-real-project \
  --owner RavvyS \
  --repo your-real-project \
  --branch main \
  --test-cmd "npm test"
```

Queue milestone PRs from your project repo:

```bash
node /Users/ravindusandun/Documents/Git100/bin/git100.mjs queue-pr \
  --day 1 \
  --title "Add core API validation and tests"
```

---

## GitHub Actions Setup (Secrets & Variables)

To keep scheduled workflows running reliably across all **365 days** (avoiding GitHub's 60-day `GITHUB_TOKEN` inactivity auto-pause and ensuring commits count on your graph):

### Repository Secrets (`Settings -> Secrets and variables -> Actions -> Secrets`)
- `STREAK_PAT` *(Required)*: Fine-Grained Personal Access Token on your account with:
  - Target project repo: **Contents (Read & Write)**, **Pull requests (Read & Write)**, **Checks (Read)**
  - Git100 engine repo: **Actions (Read & Write)**, **Contents (Read & Write)**
- `GEMINI_API_KEY` or `OPENAI_API_KEY` *(Optional — only if Tier-2 AI runner is enabled)*
- `NTFY_TOPIC` *(Optional — e.g. a private topic name on `ntfy.sh` for instant phone push)*
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` / `WEBHOOK_URL` *(Optional)*

### Repository Variables (`Settings -> Secrets and variables -> Actions -> Variables`)
- `GIT100_USERNAME`: `RavvyS`
- `GIT100_TARGET_OWNER`: `RavvyS`
- `GIT100_TARGET_REPO`: `<your-real-project-repo>`
- `GIT100_TARGET_BRANCH`: `main`
- `GIT100_TIMEZONE`: `Asia/Colombo`
- `STREAK_AUTHOR_NAME`: `RavvyS`
- `STREAK_AUTHOR_EMAIL`: your verified GitHub email (or `<id>+<username>@users.noreply.github.com`)
- `GIT100_AI_ENABLED`: `false` (flip to `true` once `roadmap/backlog.json` & API key are ready)

> **Private Repo Note:** If your target project repo is private, enable **"Include private contributions on my profile"** in GitHub Profile Settings -> Contribution settings.

---

## Local Commands, macOS Companion & Mobile PWA

```bash
# Run automated test suite
npm test

# Check live 365-day status (requires STREAK_PAT in .env or shell)
npm run status

# Dry-run the full hybrid flow without merging or pushing
npm run dry-run

# Install macOS wake & online Notification Center companion (runs on login + every 30 min)
./companion/macos/install.sh

# Launch the installable Mobile-First PWA locally (open on phone with --host 0.0.0.0, or deploy pwa/ to GitHub Pages)
npm run pwa
```
