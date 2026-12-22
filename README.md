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
- [Versions](#versions)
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
| `.github/workflows/` | `pr.yml` (runs `pipeline.yml` on a PR that is ready for review, and `actions-flow-diff` of KingsActions beside it) and `pipeline.yml` (the graph: `Verify`, `Tests`, `Result`, then `Self-update`, plus the `Label` job that adds one label per worker), `title-recheck.yml` (re-runs the title check after an edit) and `deploy.yml` (deploys and releases the changed workers) |
| `RELEASES.md` | Current release of each worker, updated by the deploy |
| `.github/scripts/` | Scripts used by the workflows |

## Workers

| Worker | Suffix | What it does |
|---|---|---|
| [webhook-dispatch](workers/webhook-dispatch/README.md) | `wd` | Authenticates any `POST` by a shared header and dispatches the configured GitHub workflows |

## How to add a worker

1. Create `workers/<name>/` with `src/index.js`, `test/*.test.js`, `wrangler.toml` (`name` = folder name, no `account_id`), `package.json` and a README.
   Pick a short release suffix (2-6 lowercase letters or digits, unique in the repo) and set it as `"releaseSuffix"` in `package.json`, then add the worker's label to [`.github/labeler.yml`](.github/labeler.yml).
2. Keep configuration out of the code: non-secret values are `[vars]`, secrets are set with `npx wrangler secret put`.
3. If the worker needs a non-secret value at deploy time, add a repo Variable named `<WORKER_NAME>_<VAR>` and map it in the deploy step of [`deploy.yml`](.github/workflows/deploy.yml).
4. Open a PR titled `[CARD-1][MINOR] Title` (see [Versions](#versions)); `pipeline.yml` runs the new tests on its own once the PR is ready for review.

When a second worker needs the same helper, move it to `shared/` then, not before.

## How deploy works

[`deploy.yml`](.github/workflows/deploy.yml) runs on every push to `main` that touches `workers/**`
and on demand (`workflow_dispatch`, optional worker name), as `ci` → `release` → `deploy`:

| Job | What it does |
|---|---|
| `ci` | `pipeline.yml` on the pushed commit (the title, secret scan, dependency review and label steps only run on a PR); a failing check never deploys |
| `release` | Reads the release type first, lists the worker folders touched by the push ([`changed_workers.py`](.github/scripts/changed_workers.py)) and computes each one's next version. It tags nothing |
| `deploy` | One matrix job per worker: `npx wrangler deploy`, then the tag and the GitHub release. They come after the deploy so a tagged version is always the live one; a worker is deployed even without a release type |
| `releases-file` | One bot commit with the `RELEASES.md` rows of the workers released on that commit |

| Name | Kind | What it is |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | repo secret | Cloudflare API token allowed to edit Workers |
| `CLOUDFLARE_ACCOUNT_ID` | repo secret | Cloudflare account id |
| `WEBHOOK_DISPATCH_TARGETS` | repo variable | `TARGETS` of `webhook-dispatch` |

Without the two secrets the deploy fails, so no version is tagged for code that is not live.

## Versions

Each worker has its own version, tagged `<major>.<minor>.<patch>-<suffix>` (e.g. `1.1.0-wd`): the
number comes first, which every tool accepts, and the suffix keeps one sequence per worker.

- The PR title carries the release type: `[CARD-1][MINOR] Title`, with `MAJOR`, `MINOR`, `PATCH` or
  `NONE` (the card bracket is optional). The label `no-version` also means no release. The `PR title` step of
  `Verify` in `pipeline.yml` checks it on every PR.
- On merge, each changed worker is deployed and, only when its deploy succeeded, gets its next
  version as a tag and a GitHub release with the PR body as notes. A PR that changes two workers
  bumps both, each in its own sequence; one that changes no worker releases nothing.
- `NONE` (or the `no-version` label) is a repository-only change: no version and no deploy.
- A manual run of `deploy` (`workflow_dispatch`) takes the worker and a `release` type, for a
  release the merge did not make.
- The live version answers in the `X-Worker-Version` header, and the Cloudflare deployment message
  names it.
- [`RELEASES.md`](RELEASES.md) keeps the current release of each worker; the deploy updates it with a
  single bot commit (`releases-file` of KingsActions).

## Validation

Every PR that is ready for review runs [`pr.yml`](.github/workflows/pr.yml), which calls the graph in
[`pipeline.yml`](.github/workflows/pipeline.yml); nothing runs on a draft. `Verify` (the release type in the
title, actionlint and [zizmor](https://docs.zizmor.sh) with `min-severity: low`, a
[gitleaks](https://github.com/gitleaks/gitleaks) secret scan of the PR's commits, all through actions of
KingsActions, and a [dependency review](#a-red-dependency-review)), then `Tests` (the tests of every worker and the release suffix check), then `Result`,
the one check to require (`pipeline / Result`). After it, `Self-update` merges a PR of the Kings Agent that only touches `.github/workflows/` and asks for no release. A separate `Label` job adds the worker labels and never gates the PR. Neither does `actions-flow-diff`, which
comments a drawing of the workflows the PR changes.
[`title-recheck.yml`](.github/workflows/title-recheck.yml) re-runs `Verify` when a title edit or a
label change flips the title verdict.
Locally:

```bash
for d in workers/*/; do (cd "$d" && npm test); done
actionlint
zizmor --offline --min-severity low .
gitleaks git --redact --log-opts="--text --remerge-diff origin/main..HEAD" .
```

### A red `Dependency review`

[`dependency-review-action`](https://github.com/actions/dependency-review-action) reads only what the
PR adds or changes, and only high and critical vulnerabilities fail, in any scope (runtime,
development or unknown): a CI-only tool also runs with the repository's token.

- **Catches:** an exact version (`==`), a range whose versions are all vulnerable, `package-lock.json`,
  `uv.lock`, an action used by tag (`@v40` or `@v40.0.0`)
- **Does not see:** a dependency with no version, an open range (`>=x`), an action pinned by SHA

When it is red, move to the patched version shown in the job summary. No input covers a false alarm or
an accepted risk: talk to the owner.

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
