# KingsWorkers — instruções pra IA

- **O que é e como usar:** [README.md](README.md).
- **Decisões:** `docs/`, local e fora do git — o repo é público.

## Regras do repo

- Tudo em **inglês** (código, logs, descrições, README), exceto este arquivo e `docs/`.
- **Nada privado:** sem ID de Notion, sem nome de org/repo de consumidor, sem segredo. Quem consome passa isso por variável ou secret.
- **Uma pasta por worker** em `workers/<nome>/`, cada uma com `wrangler.toml`, `test/` e `README.md` próprios. `name` do `wrangler.toml` = nome da pasta; sem `account_id`.
- `shared/` só nasce quando um segundo worker precisar do mesmo helper — nada de abstração especulativa.
- Segredo **só** via `wrangler secret put` (no Worker) ou secret do repo (no CI), nunca em arquivo. Valor não secreto vai em `[vars]` ou em Variable do repo.
- Comentário só pro porquê técnico não óbvio — sem citar sessão, doc ou ticket.
- `permissions` mínimo por job; action de terceiro fixada por hash com comentário da versão; de primeira parte (`actions/*`, `Kings-Platform/*`) na major mais recente.
- CI roda `workflow-audit` (zizmor) em `min-severity: low`, `gitleaks` nos commits do PR e `dependency-review-action` no que o PR adiciona.

## Versionamento

- **Uma versão por worker**, tag `x.y.z-<sigla>` (ex.: `1.1.0-wd`): número primeiro (tem ferramenta que trava com tag que não começa por número), sigla curta no `"releaseSuffix"` do `package.json` do worker. Sem tag major móvel: worker é deployado, não consumido por referência.
- O tipo vem do **título do PR**: `[KTK-1][MINOR] Título` (card opcional), `MAJOR|MINOR|PATCH|NONE`, ou label `no-version`. O deploy do merge cria a tag e a release só depois do deploy dar certo.
- Cada worker tem uma label com a sigla (`.github/labeler.yml`), colocada sozinha no PR.
- **Convenção:** repo com várias coisas versionadas → tags `x.y.z-<sigla>` + `RELEASES.md` na raiz, atualizado pela action `releases-file` do KingsActions. Se o fluxo da main já faz um commit de bot, o `RELEASES.md` entra no **mesmo** commit — nunca dois commits de bot na main.

## Git

- Trunk-based: branch curta a partir do `main`, PR pra `main`.
- Commit e PR em inglês, curtos e diretos.
- A IA abre o PR e mergeia sozinha (squash, apaga o branch) quando o tipo é `MINOR`, `PATCH` ou
  `NONE`. **`MAJOR` só com aprovação do Gui.**
- Nunca rodar `wrangler login` nem `wrangler deploy` local pela IA: o deploy é do CI.
