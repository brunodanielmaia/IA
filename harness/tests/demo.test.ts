import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runDemo } from "../src/demo.js";
import { runDir } from "../src/store.js";

test("quickstart demo completes without API keys", async () => {
  const started = Date.now();
  const state = await runDemo();
  const elapsed = Date.now() - started;
  assert.equal(state.status, "completed");
  assert.ok(elapsed < 30000, `demo took ${elapsed}ms`);
  await access(path.join(runDir(state.stateDir, state.runId), "report.md"));
  await access(path.join(runDir(state.stateDir, state.runId), "audit.jsonl"));
});
