import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { startRun } from "../src/coordinator.js";
import { git } from "../src/exec.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("completed run keeps a durable result branch with accepted files", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "result-branch",
    tasks: [
      {
        id: "write-lib",
        adapter: { type: "mock", actions: [{ write: "src/sum.js", content: "export function sum(a,b){return a+b}\n" }] },
        verify: [{ type: "files", required: ["src/sum.js"] }],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "completed");
  const branch = `harness/${state.runId}/integration`;
  const sha = (await git(["rev-parse", branch], repo)).trim();
  assert.equal(sha, state.resultCommit);
  const shown = await git(["show", `${branch}:src/sum.js`], repo);
  assert.match(shown, /export function sum/);
});
