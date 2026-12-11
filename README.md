# QA Workbench

**Human-in-the-loop Agentic QA Workbench** built on **BYOA (Bring Your Own Agent) + Ego Lite** with **GitHub OAuth** and **GitHub Checks CI/CD integration**.

Licensed under **Apache-2.0**.

---

## Why QA Workbench?

- **True BYOA (Bring Your Own Agent)**: Pair any local AI Agent CLI (`claude` Claude Code, `codex` Codex CLI, `pi` Pi Agent, `opencode` OpenCode, `gemini` Gemini CLI, or any `--agent-cmd` custom CLI) **or** connect interactive/IDE agents (Antigravity, Cursor, Windsurf, interactive sessions) directly through `qa-runner skill` — zero server-side LLM API keys required.
- **Native Ego Lite Browser Execution + Human Login Handoff**: Trials run inside isolated Ego Lite `TaskSpace` tabs bound to your real browser profile. When OAuth / SSO / 2FA / CAPTCHA appears, the runner automatically delegates control to you (`waiting_for_human`), waits for you to sign in and click **Return control to runner**, and resumes seamlessly.
- **Trusted Checkpoint Verification & Privacy-Masked PNG Evidence**: Your BYOA agent has full freedom to drive complex modern UIs (VOD video players, media uploads, dynamic forms) via `ego-browser`, while `qa-runner job checkpoint` independently verifies assertions, masks private selectors, validates PNG CRC32/scanlines, and uploads tamper-evident screenshots.
- **Centralized GitHub CI/CD Gate**: Trigger published scenario suites from GitHub Actions (`github-action/`). Workbench creates and updates **GitHub Check Runs** and sticky PR comments — and when a run enters `needs_review`, **approving or rejecting it in the Workbench Review Queue automatically updates the GitHub Check Run conclusion**.

---

## Quickstart (Local Development)

Requires **Node.js >= 24.5.0** and **Ego Lite** (`ego-browser` CLI) on your runner machine.

```bash
npm install
npm run local
```

Open [http://127.0.0.1:43286](http://127.0.0.1:43286).
In `local` mode on loopback (`127.0.0.1`), Workbench runs without OAuth setup by default (or enables GitHub OAuth automatically if `GITHUB_CLIENT_ID` & `GITHUB_CLIENT_SECRET` are set).

1. Open **Targets** (`#/targets`) and configure the web application you want to test (e.g. `vod-staging`, base URL, login paths, optional `fixturesDir` for test media files).
2. Open **BYOA Runners** (`#/runners`) → **Connect BYOA runner**, pick your Agent (`Auto-detect`, `Claude Code`, `Codex CLI`, `Pi`, `OpenCode`, `Gemini CLI`, or `External Agent · Skill mode`), and paste the generated one-line command into a terminal on your machine.
3. Open **Scenario library** → **New scenario**, write a natural-language brief, draft milestones with your connected BYOA Agent (or author milestones directly), save, and click **Run trial**.

---

## Using Any External AI Agent (`qa-runner skill`)

Even non-CLI or interactive agents (Antigravity, Cursor, Windsurf, or an interactive Claude Code / Pi terminal) can act as a BYOA runner:

1. Pair an instance in `external` mode from **BYOA Runners** (or run `qa-runner connect --agent external`).
2. Tell your AI Agent:
   ```text
   Run `~/.local/bin/qa-runner skill` and execute the next queued QA Workbench job.
   ```
3. Your agent uses `qa-runner job claim --json`, drives Ego Lite natively via `ego-browser`, calls `qa-runner job handoff` if login is needed, records each milestone via `qa-runner job checkpoint <milestone-id>`, and finalizes with `qa-runner job finish`.

---

## Self-Hosted Team Server (GitHub OAuth + Docker)

1. Create a **GitHub OAuth App** with Authorization callback URL:
   `https://qa.your-domain.com/auth/github/callback`
2. Start with Docker Compose behind your HTTPS reverse proxy:

```bash
export QA_ORIGIN="https://qa.your-domain.com"
export GITHUB_CLIENT_ID="Iv1...."
export GITHUB_CLIENT_SECRET="..."
export GITHUB_ALLOWED_ORGS="your-github-org"
export QA_CI_TOKEN="$(openssl rand -base64 36)"
export GITHUB_TOKEN="<your-github-token>" # Or GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY + GITHUB_APP_INSTALLATION_ID

docker compose -f docker/compose.yaml up -d --build
```

### Environment Variables

| Variable | Description |
|---|---|
| `QA_ORIGIN` | Public HTTPS URL of QA Workbench (required in `server` mode) |
| `QA_PORT` / `QA_BIND` | Listen port (default `43286`) and bind address |
| `QA_DATA_DIR` | Directory for `workbench.sqlite` and evidence files |
| `QA_TARGETS_FILE` | Optional YAML file (`qa.targets.example.yaml`) seeded on startup |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth credentials (required in `server` mode) |
| `GITHUB_ALLOWED_ORGS` | Comma-separated GitHub orgs allowed to sign in |
| `GITHUB_ALLOWED_USERS` | Comma-separated GitHub usernames allowed to sign in |
| `GITHUB_REVIEWERS` | Comma-separated usernames with `reviewer` role (defaults to all allowed users) |
| `QA_CI_TOKEN` | Bearer token for `POST /api/ci/runs` from GitHub Actions |
| `GITHUB_TOKEN` | Token with `checks:write` & `pull-requests:write` for Check Run & PR Comment sync (or configure `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID`) |
| `GITHUB_WEBHOOK_SECRET` | Optional secret for `POST /api/webhooks/github` (`check_run.rerequested` support) |

---

## GitHub Actions CI/CD Integration

Publish passing scenarios in QA Workbench, then add this workflow to your application repository:

```yaml
name: QA Workbench
on:
  pull_request:
  deployment_status:

jobs:
  qa-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: Airine/qa-workbench/github-action@main
        with:
          workbench-url: ${{ vars.QA_WORKBENCH_URL }}
          api-token: ${{ secrets.QA_CI_TOKEN }}
          target: vod-staging
          override-url: ${{ github.event.deployment_status.target_url }}
          tags: "smoke,vod"
          wait: "false" # Workbench manages the GitHub Check Run lifecycle & human review callback
```

---

## Verification & Tests

```bash
npm run build
npm test
```
