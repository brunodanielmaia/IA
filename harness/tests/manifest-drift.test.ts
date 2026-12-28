import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { approveRun, resumeRun, startRun } from "../src/coordinator.js";
import { readAudit } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("resume refuses a changed manifest unless the flag is set", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "drift",
    governance: { rules: [{ id: "gate", action: "require_approval", tasks: ["only"] }] },
    tasks: [{ id: "only", adapter: { type: "mock", actions: [{ write: "x.txt", content: "x\n" }] } }],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  await writeFile(
    manifest,
    `${JSON.stringify({
      name: "drift-changed",
      governance: { rules: [{ id: "gate", action: "require_approval", tasks: ["only"] }] },
      tasks: [{ id: "only", adapter: { type: "mock", actions: [{ write: "x.txt", content: "x\n" }] } }],
    })}\n`,
    "utf8",
  );
  await approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "only", by: "tester" });
  await assert.rejects(() => resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) }), /Manifest changed/);
  const resumed = await resumeRun({
    runId: paused.runId,
    stateDir: stateDirFor(repo),
    acceptManifestChange: true,
  });
  assert.equal(resumed.status, "completed");
  const audit = await readAudit(stateDirFor(repo), paused.runId);
  const changed = audit.find((event) => event.type === "run.manifest_changed");
  assert.ok(changed);
  assert.equal(typeof changed?.detail?.previous, "string");
  assert.equal(typeof changed?.detail?.next, "string");
});
