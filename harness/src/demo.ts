import { spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyChain, readJournal } from "./audit-chain.js";
import { approveRun, resumeRun, startRun } from "./coordinator.js";
import { readDiagnosis } from "./diagnose.js";
import { git } from "./exec.js";
import { runPreflight } from "./preflight.js";
import { auditPath, loadState, runDir } from "./store.js";
import { sleep } from "./time.js";
import type { RunState } from "./types.js";

export async function runDemo(scenario = "all"): Promise<RunState> {
  const quickstart = await runQuickstart();
  if (scenario === "quickstart") return quickstart;
  const summaries: string[] = [];
  if (scenario === "all" || scenario === "crash") summaries.push(await scenarioCrash());
  if (scenario === "all" || scenario === "handoff") summaries.push(await scenarioHandoff());
  if (scenario === "all" || scenario === "conflict") summaries.push(await scenarioConflict());
  if (scenario === "all" || scenario === "stall") summaries.push(await scenarioStall());
  if (scenario === "all" || scenario === "diagnose") summaries.push(await scenarioDiagnose());
  if (scenario === "all" || scenario === "approval") summaries.push(await scenarioApproval());
  if (scenario === "all" || scenario === "audit") summaries.push(await scenarioAudit(quickstart));
  if (scenario === "all") {
    console.log("\n== v2 summary ==");
    for (const line of summaries) console.log(`- ${line}`);
    console.log(`result branch: ${quickstart.resultBranch} @ ${quickstart.resultCommit}`);
  }
  return quickstart;
}

async function runQuickstart(): Promise<RunState> {
  const repoPath = await seedRepo("harness-demo-");
  const manifest = path.join(harnessRoot(), "examples", "quickstart", "workflow.json");
  const state = await startRun({
    manifestPath: manifest,
    repoPath,
    stateDir: path.join(repoPath, ".harness"),
  });
  console.log(`quickstart: ${state.status} result ${state.resultBranch} ${state.resultCommit}`);
  return state;
}

async function scenarioCrash(): Promise<string> {
  const repo = await seedRepo("harness-crash-");
  const manifest = await writeJson(repo, "crash.json", {
    name: "crash-recover",
    concurrency: 1,
    defaults: { timeoutMs: 15000, checkpoint: "interval", checkpointIntervalMs: 150 },
    tasks: [
      {
        id: "first",
        adapter: { type: "mock", actions: [{ write: "first.txt", content: "done\n" }] },
        verify: [{ type: "files", required: ["first.txt"] }],
      },
      {
        id: "slow",
        dependsOn: ["first"],
        checkpoint: "interval",
        checkpointIntervalMs: 150,
        adapter: {
          type: "shell",
          command: "echo salvaged > progress.txt && sleep 8",
        },
        verify: [{ type: "files", required: ["first.txt", "progress.txt"] }],
      },
    ],
  });
  const runId = "run_crash_demo";
  const child = spawn(process.execPath, [cliPath(), "run", manifest, "--repo", repo, "--state-dir", path.join(repo, ".harness"), "--run-id", runId], {
    stdio: "ignore",
  });
  const checkpoint = await waitForCheckpoint(repo, runId, "slow", 6000);
  child.kill("SIGKILL");
  await sleep(200);
  const resumed = await resumeRun({ runId, stateDir: path.join(repo, ".harness") });
  const summary = `salvaged checkpoint ${checkpoint}; completed tasks not redone; result branch ${resumed.resultBranch} kept at ${resumed.resultCommit}`;
  console.log(summary);
  if (resumed.tasks.first?.attempts !== 1) {
    throw new Error("crash demo re-executed a completed task");
  }
  return summary;
}

async function scenarioHandoff(): Promise<string> {
  const repo = await seedRepo("harness-handoff-");
  const manifest = await writeJson(repo, "handoff.json", {
    name: "retry-handoff",
    concurrency: 1,
    tasks: [
      {
        id: "fix",
        retries: 1,
        adapter: {
          type: "shell",
          command:
            'if [ "$HARNESS_ATTEMPT" = "1" ]; then echo bad > result.txt; else node -e \'const fs=require("fs"); const p=JSON.parse(fs.readFileSync(process.env.HARNESS_HANDOFF,"utf8")); if(!p.previousAttempts[0]) process.exit(1); fs.writeFileSync("result.txt","good\\n"); fs.writeFileSync("handoff-seen.txt","yes\\n");\'; fi',
        },
        verify: [
          { type: "command", command: "grep -q good result.txt" },
          { type: "files", required: ["handoff-seen.txt"] },
        ],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: path.join(repo, ".harness") });
  const summary = `retry with handoff: ${state.status}, attempts=${state.tasks.fix?.attempts}`;
  console.log(summary);
  return summary;
}

async function scenarioConflict(): Promise<string> {
  const repo = await seedRepo("harness-conflict-");
  await writeFile(path.join(repo, "src", "config.js"), "export const mode = 'base';\n", "utf8");
  await git(["add", "-A"], repo);
  await git(["commit", "-m", "chore: add config"], repo);
  const manifest = await writeJson(repo, "conflict.json", {
    name: "parallel-conflict",
    concurrency: 2,
    integration: { onConflict: "resolve_then_escalate", maxResolutionAttempts: 1 },
    tasks: [
      {
        id: "left",
        adapter: { type: "mock", delayMs: 40, actions: [{ write: "src/config.js", content: "export const mode = 'left';\n" }] },
        resolver: {
          type: "shell",
          command: "printf \"%s\\n\" \"export const mode = 'resolved';\" > src/config.js",
        },
        verify: [{ type: "files", required: ["src/config.js"] }],
      },
      {
        id: "right",
        adapter: { type: "mock", delayMs: 40, actions: [{ write: "src/config.js", content: "export const mode = 'right';\n" }] },
        resolver: {
          type: "shell",
          command: "printf \"%s\\n\" \"export const mode = 'resolved';\" > src/config.js",
        },
        verify: [{ type: "files", required: ["src/config.js"] }],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: path.join(repo, ".harness") });
  const summary = `parallel conflict: ${state.status}`;
  console.log(summary);
  return summary;
}

async function scenarioStall(): Promise<string> {
  const repo = await seedRepo("harness-stall-");
  const manifest = await writeJson(repo, "stall.json", {
    name: "stall-budget",
    stall: { sameDiffRepeats: 2, sameFailureRepeats: 2, action: "stop_retrying" },
    budget: { maxAttemptsTotal: 10, onExhausted: "pause" },
    tasks: [
      {
        id: "loop",
        retries: 5,
        adapter: { type: "shell", command: "echo same > result.txt" },
        verify: [{ type: "command", command: "grep -q good result.txt" }],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: path.join(repo, ".harness") });
  const summary = `stall and budget: task=${state.tasks.loop?.status} attempts=${state.tasks.loop?.attempts} cost=${state.budget?.costUnitsUsed}`;
  console.log(summary);
  return summary;
}

async function scenarioDiagnose(): Promise<string> {
  const repo = await seedRepo("harness-diag-");
  const counter = path.join(repo, ".harness", "flake-count");
  await mkdir(path.join(repo, ".harness"), { recursive: true });
  const manifest = await writeJson(repo, "diag.json", {
    name: "diagnose",
    tasks: [
      {
        id: "flaky",
        adapter: { type: "mock", actions: [{ write: "ok.txt", content: "ok\n" }] },
        verify: [
          {
            type: "command",
            command: `node -e 'const fs=require("fs"); const p=${JSON.stringify(counter)}; const n=fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0; fs.writeFileSync(p, String(n+1)); process.exit(n===0?1:0)'`,
            flakeReruns: 2,
            flakePolicy: "rerun_gate_only",
          },
        ],
      },
    ],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: path.join(repo, ".harness") });
  const missing = await writeJson(repo, "missing.json", {
    name: "missing-tool",
    tasks: [{ id: "x", adapter: { type: "mock" }, verify: [{ type: "command", command: "definitely-not-a-command-xyz" }] }],
  });
  const preflight = await runPreflight({ manifest: JSON.parse(await readFile(missing, "utf8")), repoPath: repo });
  const diagnoses = await readDiagnosis(state);
  const summary = `diagnose: flaky=${diagnoses.some((item) => item.failureClass === "flaky_gate")} preflightMissing=${!preflight.ok}`;
  console.log(summary);
  return summary;
}

async function scenarioApproval(): Promise<string> {
  const repo = await seedRepo("harness-approve-");
  const manifest = path.join(harnessRoot(), "examples", "governed", "workflow.json");
  const paused = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: path.join(repo, ".harness") });
  const packet = path.join(runDir(paused.stateDir, paused.runId), "approvals", "publish.packet.md");
  const text = await readFile(packet, "utf8");
  console.log(text.split("\n").slice(0, 6).join("\n"));
  await approveRun({ runId: paused.runId, stateDir: paused.stateDir, taskId: "publish", by: "demo" });
  const resumed = await resumeRun({ runId: paused.runId, stateDir: paused.stateDir });
  const summary = `governed publish: ${resumed.status} diff=${resumed.tasks.publish?.approval?.diffHash}`;
  console.log(summary);
  return summary;
}

async function scenarioAudit(state: RunState): Promise<string> {
  const events = await readJournal(auditPath(state.stateDir, state.runId));
  const intact = verifyChain(events);
  const copy = events.map((event) => ({ ...event, detail: { ...(event.detail ?? {}) } }));
  if (copy[1]) copy[1].detail = { tampered: true };
  const broken = verifyChain(copy);
  const summary = `audit: intact=${intact.ok} tamperDetected=${!broken.ok} head=${intact.head}`;
  console.log(summary);
  return summary;
}

async function seedRepo(prefix: string): Promise<string> {
  const fixture = path.join(harnessRoot(), "examples", "quickstart", "fixture");
  const repoPath = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(repoPath, { recursive: true });
  await cp(fixture, repoPath, { recursive: true });
  await git(["init"], repoPath);
  await git(["config", "user.email", "harness@localhost"], repoPath);
  await git(["config", "user.name", "Harness"], repoPath);
  await git(["config", "commit.gpgsign", "false"], repoPath);
  await git(["add", "-A"], repoPath);
  await git(["commit", "-m", "chore: seed demo repository"], repoPath);
  return repoPath;
}

async function writeJson(repo: string, name: string, value: unknown): Promise<string> {
  const target = path.join(repo, name);
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return target;
}

async function waitForCheckpoint(repo: string, runId: string, taskId: string, timeoutMs: number): Promise<string> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const state = await loadState(path.join(repo, ".harness"), runId);
      const commit = state.tasks[taskId]?.checkpoint?.commit;
      if (commit) return commit;
    } catch {
      // run dir not ready yet
    }
    await sleep(100);
  }
  throw new Error("timed out waiting for crash demo checkpoint");
}

function harnessRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function cliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
}
