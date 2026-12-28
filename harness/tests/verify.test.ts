import assert from "node:assert/strict";
import test from "node:test";
import { startRun } from "../src/coordinator.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("failed verification retries with structured feedback and then succeeds", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "retry",
    concurrency: 1,
    workspace: { mode: "worktree" },
    tasks: [
      {
        id: "flaky",
        retries: 1,
        adapter: {
          type: "shell",
          command:
            "if [ \"$HARNESS_ATTEMPT\" = \"1\" ]; then echo bad > result.txt; else echo good > result.txt; fi",
        },
        verify: [{ type: "command", command: "grep -q good result.txt" }],
      },
    ],
  });

  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  assert.equal(state.status, "completed");
  assert.equal(state.tasks.flaky?.attempts, 2);
  assert.equal(state.tasks.flaky?.status, "completed");
});

test("verification failure exhausts the retry budget", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "no-retry",
    concurrency: 1,
    workspace: { mode: "worktree" },
    tasks: [
      {
        id: "broken",
        retries: 0,
        adapter: { type: "mock", actions: [{ write: "result.txt", content: "bad\n" }] },
        verify: [{ type: "command", command: "grep -q good result.txt" }],
      },
    ],
  });

  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  assert.equal(state.status, "failed");
  assert.equal(state.tasks.broken?.status, "failed");
  assert.equal(state.tasks.broken?.attempts, 1);
  assert.match(state.tasks.broken?.lastError ?? "", /good|exit|grep/i);
});
