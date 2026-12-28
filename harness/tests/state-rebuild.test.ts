import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { approveRun, resumeRun, startRun } from "../src/coordinator.js";
import { statePath } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("truncated state.json is rebuilt from the journal and the run finishes", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "rebuild",
    governance: { rules: [{ id: "gate", action: "require_approval", tasks: ["second"] }] },
    tasks: [
      { id: "first", adapter: { type: "mock", actions: [{ write: "a.txt", content: "a\n" }] } },
      {
        id: "second",
        dependsOn: ["first"],
        adapter: { type: "mock", actions: [{ write: "b.txt", content: "b\n" }] },
      },
    ],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(paused.status, "paused");
  const file = statePath(stateDirFor(repo), paused.runId);
  const raw = await readFile(file, "utf8");
  await writeFile(file, raw.slice(0, Math.floor(raw.length / 2)), "utf8");
  const rebuilt = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(rebuilt.status, "paused");
  await approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "second", by: "tester" });
  const done = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(done.status, "completed");
  assert.equal(done.tasks.first?.attempts, 1);
});
