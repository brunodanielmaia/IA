import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { startRun } from "../src/coordinator.js";
import { readDiagnosis } from "../src/diagnose.js";
import { loadManifest } from "../src/manifest.js";
import { runPreflight } from "../src/preflight.js";
import { exportRegression } from "../src/regression.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("flaky gate reruns without consuming another agent attempt", async () => {
  const repo = await createTempRepo();
  await mkdir(path.join(repo, ".harness"), { recursive: true });
  const counter = path.join(repo, ".harness", "flake-count");
  const manifest = await writeManifest(repo, {
    name: "flake",
    tasks: [
      {
        id: "flaky",
        adapter: { type: "mock", actions: [{ write: "ok.txt", content: "ok\n" }] },
        verify: [
          {
            type: "command",
            command: `node -e 'const fs=require("fs"); const p=${JSON.stringify(counter)}; const n=fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0; fs.writeFileSync(p, String(n+1)); process.exit(n===0?1:0)'`,
            flakeReruns: 2,
          },
        ],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.equal(state.status, "completed");
  assert.equal(state.tasks.flaky?.attempts, 1);
  const diagnoses = await readDiagnosis(state);
  assert.ok(diagnoses.some((item) => item.failureClass === "flaky_gate"));
});

test("preflight catches a missing gate executable", async () => {
  const repo = await createTempRepo();
  const manifestPath = await writeManifest(repo, {
    name: "missing",
    tasks: [{ id: "x", adapter: { type: "mock" }, verify: [{ type: "command", command: "definitely-not-a-command-xyz" }] }],
  });
  const result = await runPreflight({ manifest: await loadManifest(manifestPath), repoPath: repo });
  assert.equal(result.ok, false);
  await assert.rejects(
    () => startRun({ manifestPath, repoPath: repo, stateDir: stateDirFor(repo) }),
    /definitely-not-a-command-xyz|not on PATH|preflight/,
  );
});

test("diagnoses adapter, policy, and dependency failures", async () => {
  const repo = await createTempRepo();
  const adapterManifest = await writeManifest(repo, {
    name: "agent",
    tasks: [{ id: "boom", adapter: { type: "shell", command: "exit 1" } }],
  }, "agent.json");
  const agent = await startRun({ manifestPath: adapterManifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.ok((await readDiagnosis(agent)).some((item) => item.failureClass === "agent_error"));

  const denyManifest = await writeManifest(repo, {
    name: "deny",
    governance: { rules: [{ id: "no-env", action: "deny", paths: [".env"] }] },
    tasks: [{ id: "leak", adapter: { type: "mock", actions: [{ write: ".env", content: "x\n" }] } }],
  }, "deny.json");
  const denied = await startRun({ manifestPath: denyManifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.ok((await readDiagnosis(denied)).some((item) => item.failureClass === "policy_denied" && item.layer === "G"));

  const depManifest = await writeManifest(repo, {
    name: "dep",
    tasks: [
      { id: "bad", adapter: { type: "shell", command: "exit 1" } },
      { id: "later", dependsOn: ["bad"], adapter: { type: "mock" } },
    ],
  }, "dep.json");
  const dep = await startRun({ manifestPath: depManifest, repoPath: repo, stateDir: stateDirFor(repo) });
  assert.ok((await readDiagnosis(dep)).some((item) => item.failureClass === "blocked_by_dependency"));
});

test("exported regression fixture keeps the diagnosis class", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "export",
    tasks: [{ id: "boom", adapter: { type: "shell", command: "exit 1" } }],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  const out = path.join(repo, "regression");
  await exportRegression(state, out);
  const diagnoses = await readDiagnosis(state);
  assert.equal(diagnoses[0]?.failureClass, "agent_error");
});
