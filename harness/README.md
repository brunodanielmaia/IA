# Harness

Open-source multi-agent harness for long-running software work. It coordinates a DAG of tasks, isolates each task in a Git worktree, verifies the result before accepting it, checkpoints state to disk, and keeps a human in the loop when policy requires it.

The default demo uses a deterministic local adapter. No API key is required.

## Design principles

- Generate less, coordinate more. The expensive part is scheduling, isolation, verification, and resume.
- A task is not done when the agent stops talking. It is done when the gates pass.
- Parallel agents must not share a working tree.
- Long runs fail in the middle. State lives on disk so `resume` continues from the last checkpoint.
- Sensitive paths and publish steps stay under explicit policy: `allow`, `require_approval`, or `deny`.

## Architecture

```mermaid
flowchart TD
  CLI[CLI: run / status / resume / approve / verify / report]
  Manifest[Workflow manifest JSON or YAML]
  Coord[DAG coordinator]
  Store[State store and JSONL audit log]
  WS[Workspace adapter]
  WT[Git worktrees]
  Agent[Agent adapter: mock / shell / CLI]
  Gates[Verification gates]
  Policy[Governance policy]
  Report[Run summary and diffs]

  CLI --> Manifest
  Manifest --> Coord
  Coord --> Store
  Coord --> WS
  WS --> WT
  Coord --> Agent
  Agent --> WT
  Coord --> Gates
  Gates --> Policy
  Policy --> Store
  Store --> Report
```

The coordinator loads the manifest, computes the ready set, and starts up to `concurrency` tasks. Each task gets its own worktree branched from the integration branch. After the adapter returns, verification gates run in that worktree. Governance inspects operations and changed paths. Accepted work is merged into the integration branch so downstream tasks see it. Every transition is written to `state.json` and `audit.jsonl`.

## Quickstart

Requires Node.js 20+ and Git.

```bash
cd harness
npm install
npm test
npm run demo
```

`npm run demo` creates a temporary Git repository, runs `examples/quickstart/workflow.json`, and prints the run summary. The workflow writes a library and docs in parallel, then tests, then an independent review.

Manual run:

```bash
npm run build
node dist/src/cli.js --help
node dist/src/cli.js demo
```

## CLI

```text
harness run <manifest> [--repo <path>] [--state-dir <path>] [--run-id <id>]
harness status --run-id <id> [--state-dir <path>]
harness resume --run-id <id> [--state-dir <path>]
harness approve --run-id <id> [--task <id>] [--by <name>] [--note <text>]
harness verify --run-id <id> [--task <id>]
harness report --run-id <id>
harness demo
```

A paused run keeps its worktrees. Approve the waiting task, then resume:

```bash
node dist/src/cli.js approve --run-id <id> --state-dir <repo>/.harness --by you
node dist/src/cli.js resume --run-id <id> --state-dir <repo>/.harness
```

See `examples/governed/workflow.json` for a publish step that waits for approval.

## Workflow manifest

Manifests are JSON or YAML. A task declares dependencies, timeout, retry budget, adapter, verification gates, and optional operations such as `publish` or `merge`.

```json
{
  "name": "quickstart",
  "concurrency": 2,
  "workspace": { "mode": "worktree", "baseRef": "HEAD" },
  "defaults": { "timeoutMs": 15000, "retries": 1 },
  "governance": {
    "default": "allow",
    "rules": [
      { "id": "deny-secrets", "action": "deny", "paths": ["**/.env"] },
      { "id": "publish-needs-human", "action": "require_approval", "operations": ["publish"] }
    ]
  },
  "tasks": [
    {
      "id": "write-lib",
      "adapter": { "type": "mock", "actions": [{ "write": "src/sum.js", "content": "export const n = 1;\n" }] },
      "verify": [{ "type": "files", "required": ["src/sum.js"] }]
    }
  ]
}
```

Verification gate types:

- `command`: shell command that must exit 0
- `files`: required and forbidden paths
- `diff`: forbidden globs and optional `maxFiles`
- `reviewer`: independent command or adapter that must pass

## Adapters

The adapter interface is small: receive a workspace path, prompt, attempt number, and timeout; return exit status and logs.

| Adapter | Use |
|---|---|
| `mock` | Deterministic local actions for demos and tests |
| `shell` | Any command. The process gets `HARNESS_WORKSPACE`, `HARNESS_PROMPT`, `HARNESS_ATTEMPT`, and `HARNESS_FEEDBACK` |
| `cli` | Thin wrappers for Claude Code (`claude`), Codex CLI (`codex`), Grok (`grok`), Cursor (`cursor`), or a custom command |

Shell example: `examples/adapters/shell-agent.json`.

CLI wiring example: `examples/adapters/cli-agents.json`. Replace the built-in command with the binary installed on the machine. The harness does not bundle those agents.

Custom CLI:

```json
{
  "type": "cli",
  "cli": "custom",
  "command": "my-agent --cwd \"$HARNESS_WORKSPACE\" --prompt \"$HARNESS_PROMPT\""
}
```

## Isolation, checkpoints, and governance

`workspace.mode = worktree` creates a real Git worktree per task (`git worktree add`) and removes it after the task is accepted or denied. Directory mode exists for non-Git folders, but worktrees are the default for parallel code changes.

Run artifacts live under `.harness/runs/<run-id>/`:

- `state.json`: task statuses, attempts, timestamps, approvals
- `audit.jsonl`: structured event log
- `patches/`: unified diffs per task
- `report.md` and `report.json`: summary

If verification fails, the coordinator stores the gate output as feedback, retries within budget, and only then marks the task `failed`. If a rule returns `require_approval`, the run status becomes `paused` until `approve` and `resume`. If a rule returns `deny`, the task is denied and the change is not integrated.

## Tests

```bash
npm test
```

The suite covers DAG scheduling, parallel execution, real Git worktree isolation, checkpoint and resume, verification retry, governance deny and approval, manifest loading, CLI help, and the quickstart demo.
