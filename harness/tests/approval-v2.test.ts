import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { approveRun, rejectRun, resumeRun, startRun } from "../src/coordinator.js";
import { sleep } from "../src/time.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("approval is bound to the reviewed diff and invalidates if the worktree changes", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "bind",
    governance: { approval: { bindToDiff: true }, rules: [{ id: "gate", action: "require_approval", tasks: ["pub"] }] },
    tasks: [{ id: "pub", adapter: { type: "mock", actions: [{ write: "out.txt", content: "one\n" }] } }],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  const approved = await approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "pub", by: "bruno" });
  const hash = approved.tasks.pub?.approval?.diffHash;
  assert.ok(hash);
  const worktree = paused.tasks.pub?.workspacePath;
  assert.ok(worktree);
  await writeFile(path.join(worktree, "out.txt"), "changed\n", "utf8");
  const invalidated = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(invalidated.status, "paused");
  assert.equal(invalidated.tasks.pub?.status, "awaiting_approval");
  await approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "pub", by: "bruno" });
  const done = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(done.status, "completed");
});

test("expired approval returns the task to the waiting state", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "ttl",
    governance: { approval: { ttlMs: 50 }, rules: [{ id: "gate", action: "require_approval", tasks: ["pub"] }] },
    tasks: [{ id: "pub", adapter: { type: "mock", actions: [{ write: "out.txt", content: "one\n" }] } }],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  await approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "pub", by: "bruno" });
  await sleep(100);
  const resumed = await resumeRun({ runId: paused.runId, stateDir: stateDirFor(repo) });
  assert.equal(resumed.status, "paused");
  assert.equal(resumed.tasks.pub?.approval?.granted, false);
});

test("reject marks the task rejected and retry puts the reason in the next handoff", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "reject",
    governance: { rules: [{ id: "gate", action: "require_approval", tasks: ["pub"] }] },
    tasks: [{ id: "pub", adapter: { type: "mock", actions: [{ write: "out.txt", content: "one\n" }] } }],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  const rejected = await rejectRun({
    runId: paused.runId,
    stateDir: stateDirFor(repo),
    taskId: "pub",
    by: "bruno",
    reason: "not yet",
  });
  assert.equal(rejected.tasks.pub?.status, "rejected");

  const repo2 = await createTempRepo();
  const manifest2 = await writeManifest(repo2, {
    name: "reject-retry",
    governance: { rules: [{ id: "gate", action: "require_approval", tasks: ["pub"] }] },
    tasks: [
      {
        id: "pub",
        adapter: {
          type: "shell",
          command:
            'node -e \'const fs=require("fs"); const p=JSON.parse(fs.readFileSync(process.env.HARNESS_HANDOFF,"utf8")); const rejected=p.previousAttempts.some(a=>a.outcome==="rejected"); if(process.env.HARNESS_ATTEMPT!=="1" && !rejected) process.exit(2); fs.writeFileSync("out.txt","one\\n");\'',
        },
      },
    ],
  });
  const paused2 = await startRun({ manifestPath: manifest2, repoPath: repo2, stateDir: stateDirFor(repo2) });
  await rejectRun({
    runId: paused2.runId,
    stateDir: stateDirFor(repo2),
    taskId: "pub",
    by: "bruno",
    reason: "revise it",
    retry: true,
  });
  const resumed = await resumeRun({ runId: paused2.runId, stateDir: stateDirFor(repo2) });
  assert.equal(resumed.status, "paused");
});

test("approve refuses a mismatched diff hash", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "hash",
    governance: { rules: [{ id: "gate", action: "require_approval", tasks: ["pub"] }] },
    tasks: [{ id: "pub", adapter: { type: "mock", actions: [{ write: "out.txt", content: "one\n" }] } }],
  });
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  await assert.rejects(
    () => approveRun({ runId: paused.runId, stateDir: stateDirFor(repo), taskId: "pub", diffHash: "deadbeef" }),
    /Diff hash mismatch/,
  );
});
