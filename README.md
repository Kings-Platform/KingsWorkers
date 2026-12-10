# KingsWorkers

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflare&logoColor=white)
![Language](https://img.shields.io/badge/language-JavaScript-F7DF1E?logo=javascript&logoColor=black)
![GitHub Actions](https://img.shields.io/badge/GitHub_Actions-2088FF?logo=githubactions&logoColor=white)
[![License](https://img.shields.io/badge/license-GPL--3.0-brightgreen)](./LICENSE)

</br>

Small [Cloudflare Workers](https://developers.cloudflare.com/workers/) (webhooks, bridges, endpoints)
shared across projects. One folder per worker, each one deployed on its own.

- Improve reuse: an endpoint that several projects need is written, tested and deployed once.
- Improve isolation: a worker has its own config, tests and deploy, so changing one never redeploys another.

#### Index

- [Requirements](#requirements)
- [Structure](#structure)
- [Workers](#workers)
- [How to add a worker](#how-to-add-a-worker)
- [How deploy works](#how-deploy-works)
- [Validation](#validation)
- [Author](#author)

## Requirements

| Tool | Version |
|---|---|
| ![Node.js](https://img.shields.io/badge/Node.js-5FA04E?logo=nodedotjs&logoColor=white) | 24 |
| ![Wrangler](https://img.shields.io/badge/Wrangler-F38020?logo=cloudflare&logoColor=white) | 4, installed per worker |

## Structure

| Path | What it is |
|---|---|
| `workers/<name>/` | One worker: `src/`, `test/`, `wrangler.toml`, `package.json` and its own README |
| `shared/` | Helpers reused by more than one worker. Not created until a second worker needs one |
| `.github/workflows/` | `validate.yml` (tests, actionlint, zizmor) and `deploy.yml` (deploys the changed workers) |
| `.github/scripts/` | Scripts used by the workflows |

## Workers

| Worker | What it does |
|---|---|
| [webhook-dispatch](workers/webhook-dispatch/README.md) | Authenticates any `POST` by a shared header and dispatches the configured GitHub workflows |

## How to add a worker

1. Create `workers/<name>/` with `src/index.js`, `test/*.test.js`, `wrangler.toml` (`name` = folder name, no `account_id`), `package.json` and a README.
2. Keep configuration out of the code: non-secret values are `[vars]`, secrets are set with `npx wrangler secret put`.
3. If the worker needs a non-secret value at deploy time, add a repo Variable named `<WORKER_NAME>_<VAR>` and map it in the deploy step of [`deploy.yml`](.github/workflows/deploy.yml).
4. Open a PR with a `release:*` label; `validate` runs the new tests on its own.

When a second worker needs the same helper, move it to `shared/` then, not before.

## How deploy works

[`deploy.yml`](.github/workflows/deploy.yml) runs on every push to `main` that touches `workers/**`
and on demand (`workflow_dispatch`, optional worker name). [`changed_workers.py`](.github/scripts/changed_workers.py)
lists the worker folders touched by the push, and each one is deployed in its own matrix job with
`npx wrangler deploy`.

| Name | Kind | What it is |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | repo secret | Cloudflare API token allowed to edit Workers |
| `CLOUDFLARE_ACCOUNT_ID` | repo secret | Cloudflare account id |
| `WEBHOOK_DISPATCH_TARGETS` | repo variable | `TARGETS` of `webhook-dispatch` |

Without the two secrets the deploy is skipped with a notice, it does not fail. There are no release
tags: workers are deployed, not consumed by reference.

## Validation

Every PR runs [`validate.yml`](.github/workflows/validate.yml): the tests of every worker, actionlint
and [zizmor](https://docs.zizmor.sh) (through `workflow-audit` of KingsActions, `min-severity: low`).
Locally:

```bash
for d in workers/*/; do (cd "$d" && npm test); done
actionlint
zizmor --offline --min-severity low .
```

## Author

<table>
    <tr>
        <td align="center">
            <a href="https://github.com/Gui25Reis">
                <img src="https://avatars1.githubusercontent.com/u/48360732" width="100px;" alt="Gui Reis's profile picture at GitHub"/><br>
                <sub>
                    <b>Gui Reis</b>
                </sub>
            </a>
        </td>
    </tr>
</table>
