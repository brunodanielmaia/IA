import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { resolveRun, startRun } from "../src/coordinator.js";
import { git } from "../src/exec.js";
import { readAudit } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

async function seedConfig(repo: string): Promise<void> {
  await writeFile(path.join(repo, "src", "config.js"), "export const mode = 'base';\n", "utf8");
  await git(["add", "-A"], repo);
  await git(["commit", "-m", "chore: config"], repo);
}

test("parallel edits to the same line are quarantined, resolved, and re-verified", async () => {
  const repo = await createTempRepo();
  await seedConfig(repo);
  const manifest = await writeManifest(repo, {
    name: "conflict",
    concurrency: 2,
    integration: { onConflict: "resolve_then_escalate", maxResolutionAttempts: 1 },
    tasks: [
      {
        id: "left",
        adapter: { type: "mock", delayMs: 30, actions: [{ write: "src/config.js", content: "export const mode = 'left';\n" }] },
        resolver: { type: "shell", command: "printf \"%s\\n\" \"export const mode = 'resolved';\" > src/config.js" },
        verify: [{ type: "command", command: "grep -q mode src/config.js" }],
      },
      {
        id: "right",
        adapter: { type: "mock", delayMs: 30, actions: [{ write: "src/config.js", content: "export const mode = 'right';\n" }] },
        resolver: { type: "shell", command: "printf \"%s\\n\" \"export const mode = 'resolved';\" > src/config.js" },
        verify: [{ type: "command", command: "grep -q mode src/config.js" }],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "completed");
  const branch = state.resultBranch ?? "";
  const shown = await git(["show", `${branch}:src/config.js`], repo);
  assert.doesNotMatch(shown, /<<<<<<</);
  const audit = await readAudit(stateDirFor(repo), state.runId);
  assert.ok(audit.some((event) => event.type === "task.conflict"));
  assert.ok(audit.some((event) => event.type === "task.conflict_resolved"));
});

test("failed resolver escalates and human resolve completes the run", async () => {
  const repo = await createTempRepo();
  await seedConfig(repo);
  const manifest = await writeManifest(repo, {
    name: "escalate",
    concurrency: 2,
    integration: { onConflict: "resolve_then_escalate", maxResolutionAttempts: 1 },
    tasks: [
      {
        id: "left",
        adapter: { type: "mock", actions: [{ write: "src/config.js", content: "export const mode = 'left';\n" }] },
        resolver: { type: "shell", command: "exit 1" },
      },
      {
        id: "right",
        adapter: { type: "mock", actions: [{ write: "src/config.js", content: "export const mode = 'right';\n" }] },
        resolver: { type: "shell", command: "exit 1" },
      },
    ],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(paused.status, "paused");
  assert.ok((paused.pendingConflicts ?? []).length > 0);
  const taskId = paused.pendingConflicts?.[0];
  assert.ok(taskId);
  const worktree = paused.tasks[taskId]?.workspacePath;
  assert.ok(worktree);
  await writeFile(path.join(worktree, "src", "config.js"), "export const mode = 'human';\n", "utf8");
  await git(["add", "-A"], worktree);
  await git(["commit", "-m", "fix: human resolution"], worktree);
  const resolved = await resolveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId, by: "human" });
  assert.equal(resolved.tasks[taskId]?.status, "completed");
});

test("post-merge verification failure reverts the merge and quarantines the task", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "post-merge",
    concurrency: 2,
    integration: {
      onConflict: "escalate",
      verifyAfterMerge: [{ type: "command", command: "test ! -f a.txt || test ! -f b.txt" }],
    },
    tasks: [
      { id: "a", adapter: { type: "mock", actions: [{ write: "a.txt", content: "a\n" }] } },
      { id: "b", adapter: { type: "mock", actions: [{ write: "b.txt", content: "b\n" }] } },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "paused");
  assert.ok(Object.values(state.tasks).some((task) => task.status === "conflict"));
  const audit = await readAudit(stateDirFor(repo), state.runId);
  assert.ok(audit.some((event) => event.type === "task.post_merge_regression"));
});
