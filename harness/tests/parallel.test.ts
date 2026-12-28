import assert from "node:assert/strict";
import test from "node:test";
import { startRun } from "../src/coordinator.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("independent tasks run in parallel under the concurrency limit", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "parallel",
    concurrency: 2,
    workspace: { mode: "worktree" },
    tasks: [
      {
        id: "left",
        adapter: { type: "mock", delayMs: 400, actions: [{ write: "left.txt", content: "left\n" }] },
        verify: [{ type: "files", required: ["left.txt"] }],
      },
      {
        id: "right",
        adapter: { type: "mock", delayMs: 400, actions: [{ write: "right.txt", content: "right\n" }] },
        verify: [{ type: "files", required: ["right.txt"] }],
      },
    ],
  });

  const started = Date.now();
  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  const elapsed = Date.now() - started;

  assert.equal(state.status, "completed");
  assert.equal(state.tasks.left?.status, "completed");
  assert.equal(state.tasks.right?.status, "completed");
  assert.ok(elapsed < 750, `expected parallel run under 750ms, got ${elapsed}ms`);
});

test("concurrency 1 keeps independent tasks sequential", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "sequential",
    concurrency: 1,
    workspace: { mode: "worktree" },
    tasks: [
      {
        id: "left",
        adapter: { type: "mock", delayMs: 250, actions: [{ write: "left.txt", content: "left\n" }] },
      },
      {
        id: "right",
        adapter: { type: "mock", delayMs: 250, actions: [{ write: "right.txt", content: "right\n" }] },
      },
    ],
  });

  const started = Date.now();
  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  const elapsed = Date.now() - started;
  assert.equal(state.status, "completed");
  assert.ok(elapsed >= 500, `expected sequential run of at least 500ms, got ${elapsed}ms`);
});
