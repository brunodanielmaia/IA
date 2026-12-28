import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { startRun } from "../src/coordinator.js";
import { readHandoff, verifyHandoff } from "../src/handoff.js";
import { runDir } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("retry handoff carries gate failure text and the previous patch", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "handoff",
    tasks: [
      {
        id: "fix",
        retries: 1,
        adapter: {
          type: "shell",
          command:
            'if [ "$HARNESS_ATTEMPT" = "1" ]; then echo bad > result.txt; else node -e \'const fs=require("fs"); const p=JSON.parse(fs.readFileSync(process.env.HARNESS_HANDOFF,"utf8")); const fail=p.previousAttempts[0].gateFailures[0].detail; if(!fail) process.exit(2); if(!fs.existsSync(p.previousAttempts[0].patchPath)) process.exit(3); const patch=fs.readFileSync(p.previousAttempts[0].patchPath,"utf8"); if(!patch.includes("bad")) process.exit(4); fs.writeFileSync("result.txt","good\\n"); fs.writeFileSync("handoff-seen.txt","yes\\n");\'; fi',
        },
        verify: [
          { type: "command", command: "grep -q good result.txt" },
          { type: "files", required: ["handoff-seen.txt"] },
        ],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "completed");
  const packet = await readHandoff(path.join(runDir(state.stateDir, state.runId), "tasks", "fix", "handoff-attempt-2.json"));
  assert.equal(verifyHandoff(packet), true);
  packet.intent = "tampered";
  assert.equal(verifyHandoff(packet), false);
});

test("ledger records completed tasks and downstream handoff sees dependency commits", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "ledger",
    tasks: [
      { id: "lib", adapter: { type: "mock", actions: [{ write: "lib.txt", content: "lib\n" }] } },
      {
        id: "use",
        dependsOn: ["lib"],
        adapter: {
          type: "shell",
          command:
            'node -e \'const fs=require("fs"); const p=JSON.parse(fs.readFileSync(process.env.HARNESS_HANDOFF,"utf8")); if(!p.dependencies[0].commit) process.exit(2); fs.writeFileSync("use.txt","ok\\n");\'',
        },
        verify: [{ type: "files", required: ["lib.txt", "use.txt"] }],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "completed");
  const ledger = JSON.parse(await readFile(path.join(runDir(state.stateDir, state.runId), "ledger.json"), "utf8")) as {
    tasks: Array<{ id: string; status: string }>;
  };
  assert.deepEqual(
    ledger.tasks.map((task) => task.status),
    ["completed", "completed"],
  );
});
