import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resumeRun } from "../src/coordinator.js";
import { readAudit, loadState } from "../src/store.js";
import { sleep } from "../src/time.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

test("SIGKILL mid-task salvages checkpoint and does not redo completed work", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "crash",
    concurrency: 1,
    defaults: { timeoutMs: 15000, checkpoint: "interval", checkpointIntervalMs: 120 },
    tasks: [
      {
        id: "first",
        adapter: { type: "mock", actions: [{ write: "first.txt", content: "one\n" }] },
        verify: [{ type: "files", required: ["first.txt"] }],
      },
      {
        id: "slow",
        dependsOn: ["first"],
        checkpoint: "interval",
        checkpointIntervalMs: 120,
        adapter: { type: "shell", command: "echo salvaged > progress.txt && sleep 8" },
        verify: [{ type: "files", required: ["first.txt", "progress.txt"] }],
      },
    ],
  });
  const runId = "run_crash_test";
  const child = spawn(process.execPath, [cli, "run", manifest, "--repo", repo, "--state-dir", stateDirFor(repo), "--run-id", runId], {
    stdio: "ignore",
  });
  const started = Date.now();
  let checkpoint: string | undefined;
  while (Date.now() - started < 6000) {
    try {
      const state = await loadState(stateDirFor(repo), runId);
      checkpoint = state.tasks.slow?.checkpoint?.commit;
      if (checkpoint) break;
    } catch {
      // not ready
    }
    await sleep(80);
  }
  assert.ok(checkpoint, "expected a checkpoint before kill");
  child.kill("SIGKILL");
  await sleep(150);
  const resumed = await resumeRun({ runId, stateDir: stateDirFor(repo) });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.tasks.first?.attempts, 1);
  const audit = await readAudit(stateDirFor(repo), runId);
  assert.ok(audit.some((event) => event.type === "task.salvaged"));
  await access(path.join(repo, ".harness"));
});
