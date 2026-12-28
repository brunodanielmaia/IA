import assert from "node:assert/strict";
import test from "node:test";
import { approveRun, resumeRun, startRun } from "../src/coordinator.js";
import { readAudit } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("deny policy blocks sensitive paths and fails the run", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "deny",
    concurrency: 1,
    workspace: { mode: "worktree" },
    governance: {
      default: "allow",
      rules: [{ id: "no-env", action: "deny", paths: ["**/.env", ".env"] }],
    },
    tasks: [
      {
        id: "leak",
        adapter: { type: "mock", actions: [{ write: ".env", content: "SECRET=1\n" }] },
        verify: [{ type: "files", required: [".env"] }],
      },
    ],
  });

  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  assert.equal(state.status, "denied");
  assert.equal(state.tasks.leak?.status, "denied");
  const audit = await readAudit(stateDirFor(repo), state.runId);
  assert.ok(audit.some((event) => event.type === "task.denied"));
});

test("require_approval pauses the run until CLI approval and resume", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "approve",
    concurrency: 1,
    workspace: { mode: "worktree" },
    governance: {
      default: "allow",
      rules: [{ id: "publish-gate", action: "require_approval", operations: ["publish"] }],
    },
    tasks: [
      {
        id: "publish",
        operations: ["publish"],
        adapter: { type: "mock", actions: [{ write: "PUBLISHED", content: "yes\n" }] },
        verify: [{ type: "files", required: ["PUBLISHED"] }],
      },
    ],
  });

  const paused = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  assert.equal(paused.status, "paused");
  assert.deepEqual(paused.pendingApprovals, ["publish"]);

  await approveRun({
    runId: paused.runId,
    stateDir: stateDirFor(repo),
    by: "bruno",
    note: "ship it",
  });
  const resumed = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.tasks.publish?.approval?.granted, true);
  assert.equal(resumed.tasks.publish?.approval?.by, "bruno");
});
