import assert from "node:assert/strict";
import test from "node:test";
import { extendRunBudget, resumeRun, startRun } from "../src/coordinator.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("attempt budget pauses the run and extend plus resume completes it", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "budget",
    concurrency: 1,
    budget: { maxAttemptsTotal: 3, onExhausted: "pause" },
    tasks: [1, 2, 3, 4, 5].map((n) => ({
      id: `t${n}`,
      adapter: { type: "mock", actions: [{ write: `f${n}.txt`, content: `${n}\n` }] },
    })),
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(paused.status, "paused");
  assert.equal(paused.pauseReason, "budget");
  assert.equal(paused.budget?.attemptsUsed, 3);
  await extendRunBudget({ runId: paused.runId, stateDir: stateDirFor(repo), attempts: 5, by: "tester" });
  const done = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(done.status, "completed");
  assert.equal(done.budget?.attemptsUsed, 5);
});

test("stall detection stops identical failing retries early", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "stall",
    stall: { sameDiffRepeats: 2, sameFailureRepeats: 2 },
    tasks: [
      {
        id: "loop",
        retries: 5,
        adapter: { type: "shell", command: "echo same > result.txt" },
        verify: [{ type: "command", command: "grep -q good result.txt" }],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.tasks.loop?.status, "stalled");
  assert.equal(state.tasks.loop?.attempts, 2);
});

test("wall-clock budget exhaustion is recorded", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "wall",
    budget: { maxWallClockMs: 80, onExhausted: "pause" },
    tasks: [
      { id: "slow", adapter: { type: "shell", command: "sleep 0.2" } },
      { id: "later", dependsOn: ["slow"], adapter: { type: "mock", actions: [{ write: "later.txt", content: "x\n" }] } },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "paused");
  assert.equal(state.pauseReason, "budget");
  assert.equal(state.budget?.exhausted, "wall_clock");
});
