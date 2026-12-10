# webhook-dispatch

A Cloudflare Worker that turns any authenticated webhook call into GitHub `workflow_dispatch` runs.
It is service-agnostic: whatever can send a `POST` with a custom header (a Notion automation, a
form, a monitoring alert, a script) can trigger the configured workflows within seconds, instead of
waiting for a `schedule`.

The Worker never reads the request body: its shape differs per service and is not trusted. It only
authenticates the call and fans out; the dispatched workflow re-reads whatever it needs itself.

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

## Security notes

- The GitHub token lives only in the Worker, never in the webhook source.
- Most services do not sign their webhooks, so the shared header is the only authentication; use a long random value and rotate it with `wrangler secret put`.
- The body is never trusted or parsed, so a forged call can at worst trigger an extra run, and only with the secret.
- Scope the token to the target repos with Actions: write and nothing else.

## Tests

```bash
npm test
```

Uses Node's built-in test runner with a mocked `fetch`; no dependencies beyond `wrangler` for deploy.
