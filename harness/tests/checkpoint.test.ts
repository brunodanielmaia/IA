import assert from "node:assert/strict";
import test from "node:test";
import { approveRun, resumeRun, startRun } from "../src/coordinator.js";
import { loadState } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("resume continues from the checkpoint without redoing completed tasks", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "checkpoint",
    concurrency: 1,
    workspace: { mode: "worktree" },
    governance: {
      default: "allow",
      rules: [{ id: "gate", action: "require_approval", tasks: ["second"] }],
    },
    tasks: [
      {
        id: "first",
        adapter: { type: "mock", actions: [{ write: "first.txt", content: "one\n" }] },
        verify: [{ type: "files", required: ["first.txt"] }],
      },
      {
        id: "second",
        dependsOn: ["first"],
        adapter: { type: "mock", actions: [{ write: "second.txt", content: "two\n" }] },
        verify: [{ type: "files", required: ["first.txt", "second.txt"] }],
      },
      {
        id: "third",
        dependsOn: ["second"],
        adapter: { type: "mock", actions: [{ write: "third.txt", content: "three\n" }] },
        verify: [{ type: "files", required: ["third.txt"] }],
      },
    ],
  });

  const paused = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  assert.equal(paused.status, "paused");
  assert.equal(paused.tasks.first?.status, "completed");
  assert.equal(paused.tasks.first?.attempts, 1);
  assert.equal(paused.tasks.second?.status, "awaiting_approval");
  assert.equal(paused.tasks.third?.status, "pending");

  const stillPaused = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(stillPaused.status, "paused");
  assert.equal(stillPaused.tasks.first?.attempts, 1);

  await approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "second", by: "tester" });
  const resumed = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.tasks.first?.attempts, 1);
  assert.equal(resumed.tasks.second?.status, "completed");
  assert.equal(resumed.tasks.third?.status, "completed");

  const reloaded = await loadState(stateDirFor(repo), paused.runId);
  assert.equal(reloaded.tasks.first?.attempts, 1);
});
