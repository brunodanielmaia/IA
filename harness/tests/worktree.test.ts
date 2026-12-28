import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { startRun } from "../src/coordinator.js";
import { git } from "../src/exec.js";
import { runDir } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("parallel tasks write the same path in isolated git worktrees", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "isolation",
    concurrency: 2,
    workspace: { mode: "worktree" },
    tasks: [
      {
        id: "alpha",
        adapter: {
          type: "mock",
          delayMs: 80,
          actions: [{ write: "shared.txt", content: "from-alpha\n" }],
        },
        verify: [{ type: "command", command: "grep -q from-alpha shared.txt" }],
      },
      {
        id: "beta",
        adapter: {
          type: "mock",
          delayMs: 80,
          actions: [{ write: "other.txt", content: "from-beta\n" }],
        },
        verify: [{ type: "command", command: "grep -q from-beta other.txt" }],
      },
    ],
  });

  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });

  assert.equal(state.status, "completed");
  const alphaPatch = await readFile(path.join(runDir(state.stateDir, state.runId), "patches", "alpha.patch"), "utf8");
  const betaPatch = await readFile(path.join(runDir(state.stateDir, state.runId), "patches", "beta.patch"), "utf8");
  assert.match(alphaPatch, /from-alpha/);
  assert.match(betaPatch, /from-beta/);
  assert.doesNotMatch(alphaPatch, /from-beta/);
  assert.doesNotMatch(betaPatch, /from-alpha/);

  const worktrees = await git(["worktree", "list"], repo);
  assert.equal(worktrees.trim().split("\n").length, 1);
});

test("a downstream task sees files integrated from its dependencies", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "handoff",
    concurrency: 2,
    workspace: { mode: "worktree" },
    tasks: [
      {
        id: "lib",
        adapter: { type: "mock", actions: [{ write: "src/lib.js", content: "export const n = 1;\n" }] },
        verify: [{ type: "files", required: ["src/lib.js"] }],
      },
      {
        id: "use",
        dependsOn: ["lib"],
        adapter: { type: "mock", actions: [{ write: "src/use.js", content: "import { n } from './lib.js';\n" }] },
        verify: [
          { type: "files", required: ["src/lib.js", "src/use.js"] },
          { type: "command", command: "test -f src/lib.js" },
        ],
      },
    ],
  });

  const state = await startRun({
    manifestPath: manifest,
    repoPath: repo,
    stateDir: stateDirFor(repo),
  });
  assert.equal(state.status, "completed");
  assert.deepEqual(state.tasks.use?.changedFiles, ["src/use.js"]);
});
