# Harness

Harness open source para trabalho longo com vários agentes. Ele coordena um DAG de tarefas, isola cada tarefa em um worktree Git, verifica o resultado antes de aceitar, grava estado em disco e mantém uma pessoa no circuito quando a política exige.

Gerar ficou barato. Coordenar, isolar, verificar e governar em produção é o gargalo. Em tarefa longa, a confiabilidade depende do harness em volta do modelo, não só do modelo.

O demo padrão usa um adaptador local determinístico. Não precisa de chave de API.

## Princípios

- A tarefa só termina quando os gates passam.
- Agentes paralelos não compartilham a mesma árvore de trabalho.
- Execução longa falha no meio. O journal e o checkpoint permitem retomar sem perder o que já foi aceito.
- O resultado integrado permanece em um branch. O harness não faz merge automático no branch em uso.
- Caminho sensível e publicação ficam sob política explícita: `allow`, `require_approval` ou `deny`.
- Aprovação humana vale para o diff revisado, com prazo e possibilidade de recusa.

## Arquitetura

```mermaid
flowchart TD
  CLI[CLI]
  Manifest[Manifesto JSON ou YAML]
  Preflight[Preflight e lint de política]
  Coord[Coordenador DAG]
  Lease[Lease da execução]
  Journal[Journal com hash encadeado]
  WS[Worktrees Git]
  Agent[Adaptador mock, shell ou CLI]
  Gates[Gates de verificação]
  Policy[Governança e aprovação]
  Result[Branch de resultado]

  CLI --> Manifest
  Manifest --> Preflight
  Preflight --> Coord
  Coord --> Lease
  Coord --> Journal
  Coord --> WS
  Coord --> Agent
  Agent --> WS
  Coord --> Gates
  Gates --> Policy
  Policy --> Result
  Journal --> Result
```

O coordenador calcula o conjunto pronto e dispara até `concurrency` tarefas. Cada tarefa recebe um worktree próprio a partir do branch de integração. Depois do adaptador, os gates rodam nesse worktree. A governança inspeciona operações e caminhos. O trabalho aceito entra no branch de integração para as tarefas seguintes. Cada transição vai para `audit.jsonl` com `prevHash` e `hash`. `state.json` é um snapshot atômico que pode ser reconstruído pelo journal.

## v2

A v2 cobre sete problemas de harness longo:

1. Branch de resultado durável, journal, lease e salvamento de trabalho interrompido.
2. Handoff estruturado e ledger de progresso, para a próxima tentativa ver o que já foi feito.
3. Integração transacional, com quarentena de conflito e resolução.
4. Orçamento, detecção de estagnação e extensão explícita de limite.
5. Diagnóstico da falha, gate instável e preflight de prontidão.
6. Aprovação ligada ao diff, com prazo, revogação e recusa.
7. Auditoria à prova de alteração, lint de política e `audit verify`.

O mapa por camada ETCLOVG está em [docs/etclovg-map.md](docs/etclovg-map.md).

## Quickstart

Precisa de Node.js 20+ e Git.

```bash
cd harness
npm install
npm test
npm run demo
```

`npm run demo` roda o quickstart e, em seguida, os cenários da v2: queda e retomada, retry com handoff, conflito paralelo, estagnação, diagnóstico, publicação governada e verificação da cadeia de auditoria.

```bash
npm run build
node dist/src/cli.js --help
node dist/src/cli.js demo
```

## CLI

```text
harness run <manifest> [--repo <path>] [--state-dir <path>] [--run-id <id>]
harness status --run-id <id> [--state-dir <path>]
harness resume --run-id <id> [--accept-manifest-change]
harness approve --run-id <id> [--task <id>] [--by <name>] [--note <text>] [--diff-hash <hash>]
harness reject --run-id <id> --task <id> --reason <text> [--retry]
harness revoke --run-id <id> --task <id>
harness result --run-id <id>
harness handoff --run-id <id> --task <id>
harness ledger --run-id <id>
harness conflicts --run-id <id>
harness resolve --run-id <id> --task <id> [--by <name>] [--abort]
harness budget --run-id <id>
harness budget extend --run-id <id> [--attempts n] [--cost n] [--wall-clock-ms n] --by <name>
harness diagnose --run-id <id> [--json]
harness preflight <manifest>
harness audit verify --run-id <id>
harness policy lint <manifest>
harness demo [--scenario <name>|all]
```

Uma execução pausada guarda o worktree da tarefa. Aprove, depois retome:

```bash
node dist/src/cli.js approve --run-id <id> --state-dir <repo>/.harness --by voce --diff-hash <hash>
node dist/src/cli.js resume --run-id <id> --state-dir <repo>/.harness
```

## Manifesto

O manifesto é JSON ou YAML. Campos novos da v2 são opcionais. Um manifesto da v1 continua válido.

Gates de verificação:

- `command`: comando que precisa sair com código 0
- `files`: caminhos obrigatórios e proibidos
- `diff`: globs proibidos e `maxFiles`
- `reviewer`: comando ou adaptador independente

`flakeReruns` repete um gate no mesmo worktree. Falha de ambiente, como executável ausente, aparece no preflight antes de qualquer agente rodar.

## Adaptadores

| Adaptador | Uso |
|---|---|
| `mock` | Ações locais determinísticas para demo e teste |
| `shell` | Qualquer comando. O processo recebe `HARNESS_WORKSPACE`, `HARNESS_HANDOFF`, `HARNESS_LEDGER` e `HARNESS_FEEDBACK` |
| `cli` | Encaminha para Claude Code, Codex CLI, Grok, Cursor ou um comando próprio |

## Disco e resultado

Artefatos ficam em `.harness/runs/<run-id>/`:

- `state.json`: snapshot atômico
- `audit.jsonl`: journal com hash encadeado
- `audit.head`: cabeça da cadeia
- `lease.json`: dono atual da execução
- `ledger.json` e `ledger.md`: o que já foi aceito
- `approvals/`, `conflicts/`, `patches/`, `diagnosis.json`, `budget.json`

O branch de resultado padrão é `harness/<run-id>/integration`. Para inspecionar:

```bash
git log harness/<run-id>/integration
git diff HEAD..harness/<run-id>/integration
```

## Testes

```bash
npm test
```

A suíte cobre o DAG, paralelismo, worktree real, retomada, retry de verificação, governança, branch de resultado, SIGKILL com salvamento, reconstrução de estado, lease, drift de manifesto, handoff, conflito, orçamento, diagnóstico, aprovação ligada ao diff e cadeia de auditoria.
