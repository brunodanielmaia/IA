import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runDir } from "./store.js";
import type { RunState } from "./types.js";

export async function exportRegression(state: RunState, outDir: string): Promise<string> {
  await mkdir(outDir, { recursive: true });
  await cp(runDir(state.stateDir, state.runId), path.join(outDir, "run"), { recursive: true });
  await cp(state.manifestPath, path.join(outDir, "workflow.json"));
  const replay = `#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
git -C "$TMP" init
git -C "$TMP" config user.email harness@localhost
git -C "$TMP" config user.name Harness
git -C "$TMP" config commit.gpgsign false
echo seed > "$TMP/README.md"
git -C "$TMP" add -A
git -C "$TMP" commit -m "chore: seed"
node "$(dirname "$ROOT")/../dist/src/cli.js" run "$ROOT/workflow.json" --repo "$TMP" --state-dir "$TMP/.harness"
`;
  const replayPath = path.join(outDir, "replay.sh");
  await writeFile(replayPath, replay, { encoding: "utf8", mode: 0o755 });
  return replayPath;
}
