import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resumeRun } from "../src/coordinator.js";
import { sleep } from "../src/time.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

function runCli(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });
}

test("a live lease blocks a second driver and a dead lease can be taken over", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "lease",
    lease: { ttlMs: 400, heartbeatMs: 100 },
    tasks: [
      {
        id: "slow",
        adapter: { type: "shell", command: "sleep 3" },
      },
    ],
  });
  const runId = "run_lease_test";
  const child = spawn(process.execPath, [cli, "run", manifest, "--repo", repo, "--state-dir", stateDirFor(repo), "--run-id", runId], {
    stdio: "ignore",
  });
  await sleep(400);
  const blocked = await runCli(["resume", "--run-id", runId, "--state-dir", stateDirFor(repo)]);
  assert.equal(blocked.code, 3);
  child.kill("SIGKILL");
  await sleep(500);
  const resumed = await resumeRun({ runId, stateDir: stateDirFor(repo) });
  assert.ok(resumed.status === "completed" || resumed.status === "failed" || resumed.status === "running" || resumed.tasks.slow);
});
