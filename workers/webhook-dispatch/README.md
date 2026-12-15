# webhook-dispatch

A Cloudflare Worker that turns any authenticated webhook call into GitHub `workflow_dispatch` runs.
It is service-agnostic: whatever can send a `POST` with a custom header (a Notion automation, a
form, a monitoring alert, a script) can trigger the configured workflows within seconds, instead of
waiting for a `schedule`.

By default the Worker never reads the request body: its shape differs per service and is not
trusted. It only authenticates the call and fans out; the dispatched workflow re-reads whatever it
needs itself. The optional [targeted re-run](#targeted-re-run-from-a-notion-page) reads a single
page id from the body, and only to look that page up with its own token.

## How it works

```mermaid
flowchart LR
  S[Any webhook source] -->|POST + X-Webhook-Secret| W[Worker]
  W -->|workflow_dispatch| G1[repo A workflow]
  W -->|workflow_dispatch| G2[repo B workflow]
```

- `POST /` only, anything else gets `405`.
- `X-Webhook-Secret` is compared in constant time with `WEBHOOK_SECRET`, else `401`.
- Bodies over 64 KB get `413`.
- Each entry of `TARGETS` is dispatched; the response lists the status per target: `200` when all were
  dispatched, `502` when any failed.

| Name | Kind | What it is |
|---|---|---|
| `TARGETS` | var | Comma or newline separated `owner/repo:workflow-file.yml@ref`. `@ref` is optional: the repo default branch is used |
| `GITHUB_TOKEN` | secret | Fine-grained PAT with **Actions: write** (read-only metadata is implied), restricted to the target repos |
| `WEBHOOK_SECRET` | secret | Random string shared with the webhook source |
| `NOTION_TOKEN` | secret | Optional, targeted re-run only: Notion integration token, read content only, shared with the database only |
| `VERSION` | var | Set by the deploy on a release (e.g. `1.1.0-wd`); returned in the `X-Worker-Version` header |
| `NOTION_PR_PROPERTY` | var | Optional, targeted re-run only: name of the page's URL property that holds the pull request link |
| `GITHUB_WEBHOOK_SECRET` | secret | Optional, `/github` route only: the secret of the GitHub webhook, used to verify `X-Hub-Signature-256` |
| `EVIDENCE_SECTION` | var | `/github` route only: heading of the PR description section that links the evidence pages. Default `Evidence`; this deployment sets `Evidências` in `wrangler.toml` |
| `NOTION_STATUS_PROPERTY` | var | `/github` route only: status (or select) property of the evidence page. Default `Status` |
| `NOTION_APPROVED_STATUS` | var | `/github` route only: value that counts as approved. Default `Approved`; this deployment sets `Aprovada` in `wrangler.toml` |

The target workflow needs `workflow_dispatch:` in its `on:`.

## Setup

```bash
cd workers/webhook-dispatch
npm install
npx wrangler login
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy --var TARGETS:"owner/repo:workflow.yml@main"
```

Wrangler prints the Worker URL. After that, merges to `main` deploy it through
[`deploy.yml`](../../.github/workflows/deploy.yml); secrets are set once with `wrangler secret put`
and survive deploys.

## Example source: Notion automation

In a Notion database: Automations, new automation.

1. Trigger: the property that should start the run (for example **Status** edited).
2. Action: **Send webhook**, URL = the Worker URL.
3. Custom header: `X-Webhook-Secret` = the `WEBHOOK_SECRET` value.

Any other service works the same way: `POST` to the Worker URL with that header.

## Targeted re-run from a Notion page

When `NOTION_TOKEN` and `NOTION_PR_PROPERTY` are set and the body carries a Notion page id (`data.id`,
as a Notion automation sends it), the Worker refreshes only that page's pull request:

1. Reads the page through the Notion API and takes the URL in `NOTION_PR_PROPERTY`
   (`https://github.com/<owner>/<repo>/pull/<n>`). Any repo the GitHub token can read works: this
   path does not use `TARGETS`.
2. Reads the pull request for its head commit. A draft is reported (`draft`) and nothing else
   happens: a draft starts no pipeline, and the sweep would not help.
3. Lists the `pull_request` runs of that commit, from any workflow, newest first, and takes the first
   run that has an **evidence job**: one whose name has a `/`-separated segment equal to `evidence`,
   case-insensitive (`pipeline / Evidence / evidence / evidence` matches; `Evidence gate` does not).
4. If that run is still in progress, nothing is done (`in progress`): it reads the page when it
   gets there. Otherwise only that job is re-run (`POST /actions/jobs/{id}/rerun`); GitHub also
   re-runs the jobs that depend on it, such as the result job.

The check is refreshed on the PR itself, on its branch, and no `workflow_dispatch` run is created.
Any lookup that cannot resolve (no page id, no URL, a Notion or GitHub error, no evidence job, a
refused re-run) falls back to the normal dispatch of every `TARGETS` entry, so `TARGETS` is only that
fallback list. The GitHub token also needs **Actions: read** for the run and job lists, which
**Actions: write** already grants, and read access to the PR's repo. One JSON line is logged per call.

## Re-run when GitHub reports a failed run: `POST /github`

An approval made in Notion while the PR's tests are still running comes too late for the evidence
job, and GitHub cannot re-run a job of a run in progress. This route closes that gap: GitHub tells
the Worker when a run finishes, and the Worker re-runs the evidence job then, if the evidence is
approved by now.

- Authenticated by GitHub's `X-Hub-Signature-256` (HMAC SHA-256 of the raw body with
  `GITHUB_WEBHOOK_SECRET`, constant-time compare). Missing or wrong signature: `401`. The Notion
  route and its `X-Webhook-Secret` are unchanged.
- Only `workflow_run` with action `completed`, event `pull_request` and conclusion `failure` is
  handled; everything else, `ping` included, gets `200` and nothing happens.
- In that run it finds the evidence job (same matcher as above) and acts only if that job failed.
- Loop guard: it reads the PR description, takes the Notion pages linked under the
  `EVIDENCE_SECTION` heading, reads each one's status with `NOTION_TOKEN`, and re-runs the job only
  when every page is in `NOTION_APPROVED_STATUS`. It also does nothing when the run's attempt is
  above 3, or when the PR is closed, a draft, or has a newer head commit than the run.
- Once the signature is good the answer is always `200` (a `5xx` would mark the delivery failed in
  GitHub); the outcome, errors included, is one JSON line in the logs.

Setup, once, as an organization owner (no repo needs changes):

1. `npx wrangler secret put GITHUB_WEBHOOK_SECRET` with a long random value.
2. Organization settings, Webhooks, Add webhook: payload URL
   `https://webhook-dispatch.kings-platform.workers.dev/github`, content type `application/json`,
   the same secret, events: **Workflow runs** only.
3. `GITHUB_TOKEN` needs **Pull requests: read** and **Actions: read and write** on the repos, and
   `NOTION_TOKEN` must be set.

## Security notes

- The GitHub token lives only in the Worker, never in the webhook source.
- Most services do not sign their webhooks, so the shared header is the only authentication on `/` (`/github` verifies GitHub's signature); use a long random value and rotate it with `wrangler secret put`.
- What the body says is never trusted: at most a page id is taken from it and looked up with the Worker's own Notion token, and only repos the token can reach are touched. A forged call can at worst re-run an evidence job or trigger a target's run, and only with the secret.
- Scope the token to the target repos with Actions: write and nothing else.

## Tests

```bash
npm test
```

Uses Node's built-in test runner with a mocked `fetch`; no dependencies beyond `wrangler` for deploy.
