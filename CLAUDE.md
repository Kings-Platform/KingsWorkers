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
- CI roda `workflow-audit` (zizmor) em `min-severity: low`.

## Versionamento

- **Sem tags de release:** worker é deployado, não consumido por referência. O deploy é o merge na `main`.
- Todo PR leva label: `release:major`, `release:minor`, `release:patch` ou `no-release`. Mais de um `release:*` é erro. As labels só classificam a mudança.

## Git

- Trunk-based: branch curta a partir do `main`, PR pra `main`.
- Commit e PR em inglês, curtos e diretos.
- A IA abre o PR e mergeia sozinha (squash, apaga o branch) quando a label é `release:minor`,
  `release:patch` ou `no-release`. **`release:major` só com aprovação do Gui.**
- Nunca rodar `wrangler login` nem `wrangler deploy` local pela IA: o deploy é do CI.
