#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readAuditHead, verifyChain, exportJournalCsv, readJournal } from "./audit-chain.js";
import {
  approveRun,
  extendRunBudget,
  rejectRun,
  resolveRun,
  resumeRun,
  revokeRun,
  startRun,
  verifyRun,
} from "./coordinator.js";
import { runDemo } from "./demo.js";
import { readDiagnosis } from "./diagnose.js";
import { HarnessError } from "./errors.js";
import { git, gitAllowFail } from "./exec.js";
import { readHandoff, renderHandoff } from "./handoff.js";
import { renderLedger } from "./ledger.js";
import { readLease, leasePathFor } from "./lease.js";
import { loadManifest } from "./manifest.js";
import { lintPolicy } from "./policy-lint.js";
import { runPreflight } from "./preflight.js";
import { exportRegression } from "./regression.js";
import { writeReport } from "./report.js";
import { auditHeadPath, auditPath, loadState, runDir } from "./store.js";
import type { RunState } from "./types.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.flags.help || parsed.command === "help" || parsed.command === "") {
    printHelp();
    return 0;
  }

  try {
    switch (parsed.command) {
      case "run":
        return await cmdRun(parsed);
      case "status":
        return await cmdStatus(parsed);
      case "resume":
        return await cmdResume(parsed);
      case "approve":
        return await cmdApprove(parsed);
      case "reject":
        return await cmdReject(parsed);
      case "revoke":
        return await cmdRevoke(parsed);
      case "verify":
        return await cmdVerify(parsed);
      case "report":
        return await cmdReport(parsed);
      case "demo":
        return await cmdDemo(parsed);
      case "preflight":
        return await cmdPreflight(parsed);
      case "result":
        return await cmdResult(parsed);
      case "handoff":
        return await cmdHandoff(parsed);
      case "ledger":
        return await cmdLedger(parsed);
      case "conflicts":
        return await cmdConflicts(parsed);
      case "resolve":
        return await cmdResolve(parsed);
      case "budget":
        return await cmdBudget(parsed);
      case "diagnose":
        return await cmdDiagnose(parsed);
      case "export-regression":
        return await cmdExport(parsed);
      case "audit":
        return await cmdAudit(parsed);
      case "policy":
        return await cmdPolicy(parsed);
      default:
        console.error(`Unknown command: ${parsed.command}`);
        printHelp();
        return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    return error instanceof HarnessError ? error.exitCode : 1;
  }
}

async function cmdRun(parsed: ParsedArgs): Promise<number> {
  const manifestPath = parsed.positionals[0];
  if (!manifestPath) throw new HarnessError("CLI", "run requires a workflow manifest path");
  const state = await startRun({
    manifestPath,
    repoPath: stringFlag(parsed, "repo"),
    stateDir: stringFlag(parsed, "state-dir"),
    runId: stringFlag(parsed, "run-id"),
  });
  printState(state);
  return exitFor(state);
}

async function cmdStatus(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  printState(state);
  const lease = await readLease(leasePathFor(runDir(state.stateDir, state.runId)));
  if (lease) console.log(`lease: pid=${lease.pid} owner=${lease.owner}`);
  if (state.resultBranch) console.log(`result: ${state.resultBranch} ${state.resultCommit ?? ""}`.trim());
  return 0;
}

async function cmdResume(parsed: ParsedArgs): Promise<number> {
  const state = await resumeRun({
    runId: requireRunId(parsed),
    stateDir: resolveStateDir(parsed),
    manifestPath: stringFlag(parsed, "manifest"),
    acceptManifestChange: Boolean(parsed.flags["accept-manifest-change"]),
  });
  printState(state);
  return exitFor(state);
}

async function cmdApprove(parsed: ParsedArgs): Promise<number> {
  const state = await approveRun({
    runId: requireRunId(parsed),
    stateDir: resolveStateDir(parsed),
    taskId: stringFlag(parsed, "task"),
    by: stringFlag(parsed, "by"),
    note: stringFlag(parsed, "note"),
    diffHash: stringFlag(parsed, "diff-hash"),
  });
  printState(state);
  return 0;
}

async function cmdReject(parsed: ParsedArgs): Promise<number> {
  const taskId = stringFlag(parsed, "task");
  const reason = stringFlag(parsed, "reason");
  if (!taskId || !reason) throw new HarnessError("CLI", "reject requires --task and --reason");
  const state = await rejectRun({
    runId: requireRunId(parsed),
    stateDir: resolveStateDir(parsed),
    taskId,
    by: stringFlag(parsed, "by"),
    reason,
    retry: Boolean(parsed.flags.retry),
  });
  printState(state);
  return exitFor(state);
}

async function cmdRevoke(parsed: ParsedArgs): Promise<number> {
  const taskId = stringFlag(parsed, "task");
  if (!taskId) throw new HarnessError("CLI", "revoke requires --task");
  const state = await revokeRun({
    runId: requireRunId(parsed),
    stateDir: resolveStateDir(parsed),
    taskId,
    by: stringFlag(parsed, "by"),
  });
  printState(state);
  return 0;
}

async function cmdVerify(parsed: ParsedArgs): Promise<number> {
  const state = await verifyRun({
    runId: requireRunId(parsed),
    stateDir: resolveStateDir(parsed),
    taskId: stringFlag(parsed, "task"),
  });
  printState(state);
  const failed = Object.values(state.tasks).some((task) => (task.verification ?? []).some((record) => !record.ok));
  return failed ? 2 : 0;
}

async function cmdReport(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  const written = await writeReport(state);
  console.log(written.markdownPath);
  return 0;
}

async function cmdDemo(parsed: ParsedArgs): Promise<number> {
  const scenario = stringFlag(parsed, "scenario") ?? "all";
  const state = await runDemo(scenario);
  printState(state);
  console.log(`demo repo: ${state.repoPath}`);
  return exitFor(state);
}

async function cmdPreflight(parsed: ParsedArgs): Promise<number> {
  const manifestPath = parsed.positionals[0];
  if (!manifestPath) throw new HarnessError("CLI", "preflight requires a manifest");
  const manifest = await loadManifest(manifestPath);
  const repo = path.resolve(stringFlag(parsed, "repo") ?? manifest.workspace?.repo ?? process.cwd());
  const result = await runPreflight({ manifest, repoPath: repo });
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 2;
}

async function cmdResult(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  console.log(`branch: ${state.resultBranch ?? state.integrationBranch ?? "none"}`);
  console.log(`commit: ${state.resultCommit ?? "none"}`);
  if (state.resultBranch) {
    const stat = await gitAllowFail(["diff", "--stat", `${state.baseRef}..${state.resultBranch}`], state.repoPath);
    console.log(stat.stdout.trim() || "(no diff)");
  }
  return 0;
}

async function cmdHandoff(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  const taskId = stringFlag(parsed, "task");
  if (!taskId) throw new HarnessError("CLI", "handoff requires --task");
  const attempt = state.tasks[taskId]?.attempts ?? 1;
  const file = path.join(runDir(state.stateDir, state.runId), "tasks", taskId, `handoff-attempt-${attempt}.json`);
  const packet = await readHandoff(file);
  console.log(renderHandoff(packet));
  return 0;
}

async function cmdLedger(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  const file = path.join(runDir(state.stateDir, state.runId), "ledger.md");
  console.log(await readFile(file, "utf8"));
  return 0;
}

async function cmdConflicts(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  console.log((state.pendingConflicts ?? []).join("\n") || "none");
  return 0;
}

async function cmdResolve(parsed: ParsedArgs): Promise<number> {
  const taskId = stringFlag(parsed, "task");
  if (!taskId) throw new HarnessError("CLI", "resolve requires --task");
  const state = await resolveRun({
    runId: requireRunId(parsed),
    stateDir: resolveStateDir(parsed),
    taskId,
    by: stringFlag(parsed, "by"),
    abort: Boolean(parsed.flags.abort),
  });
  printState(state);
  return exitFor(state);
}

async function cmdBudget(parsed: ParsedArgs): Promise<number> {
  if (parsed.positionals[0] === "extend") {
    const by = stringFlag(parsed, "by");
    if (!by) throw new HarnessError("CLI", "budget extend requires --by");
    const state = await extendRunBudget({
      runId: requireRunId(parsed),
      stateDir: resolveStateDir(parsed),
      attempts: numberFlag(parsed, "attempts"),
      cost: numberFlag(parsed, "cost"),
      wallClockMs: numberFlag(parsed, "wall-clock-ms"),
      by,
    });
    printState(state);
    return 0;
  }
  const state = await loadFromFlags(parsed);
  console.log(JSON.stringify(state.budget ?? {}, null, 2));
  return 0;
}

async function cmdDiagnose(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  const diagnoses = await readDiagnosis(state);
  if (parsed.flags.json) {
    console.log(JSON.stringify(diagnoses, null, 2));
  } else {
    for (const item of diagnoses) {
      console.log(`${item.taskId}\t${item.failureClass}\t${item.layer}\t${item.recommendation}`);
    }
  }
  return 0;
}

async function cmdExport(parsed: ParsedArgs): Promise<number> {
  const out = stringFlag(parsed, "out");
  if (!out) throw new HarnessError("CLI", "export-regression requires --out");
  const state = await loadFromFlags(parsed);
  console.log(await exportRegression(state, path.resolve(out)));
  return 0;
}

async function cmdAudit(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positionals[0];
  const state = await loadFromFlags(parsed);
  const events = await readJournal(auditPath(state.stateDir, state.runId));
  if (action === "verify") {
    const result = verifyChain(events);
    const head = await readAuditHead(auditHeadPath(state.stateDir, state.runId));
    if (head && result.head && head.head !== result.head) {
      console.error(`audit.head mismatch at count ${head.count}`);
      return 4;
    }
    if (!result.ok) {
      console.error(`audit chain broken at seq ${result.brokenSeq}: ${result.reason}`);
      return 4;
    }
    console.log(`audit chain intact: ${result.count} events, head ${result.head}`);
    return 0;
  }
  if (action === "export") {
    const format = stringFlag(parsed, "format") ?? "jsonl";
    if (format === "csv") console.log(await exportJournalCsv(events));
    else console.log(events.map((event) => JSON.stringify(event)).join("\n"));
    return 0;
  }
  throw new HarnessError("CLI", "audit requires verify or export");
}

async function cmdPolicy(parsed: ParsedArgs): Promise<number> {
  if (parsed.positionals[0] !== "lint") throw new HarnessError("CLI", "policy requires lint");
  const manifestPath = parsed.positionals[1];
  if (!manifestPath) throw new HarnessError("CLI", "policy lint requires a manifest");
  const findings = lintPolicy(await loadManifest(manifestPath));
  console.log(JSON.stringify(findings, null, 2));
  return findings.some((item) => item.severity === "error") ? 2 : 0;
}

async function loadFromFlags(parsed: ParsedArgs): Promise<RunState> {
  return loadState(resolveStateDir(parsed), requireRunId(parsed));
}

function resolveStateDir(parsed: ParsedArgs): string {
  return path.resolve(stringFlag(parsed, "state-dir") ?? path.join(process.cwd(), ".harness"));
}

function requireRunId(parsed: ParsedArgs): string {
  const runId = stringFlag(parsed, "run-id") ?? parsed.positionals.find((item) => item.startsWith("run_"));
  if (!runId) throw new HarnessError("CLI", "this command requires --run-id");
  return runId;
}

function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === "string" ? value : undefined;
}

function numberFlag(parsed: ParsedArgs, name: string): number | undefined {
  const value = stringFlag(parsed, name);
  return value === undefined ? undefined : Number(value);
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      flags.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) flags[key] = true;
      else {
        flags[key] = next;
        i += 1;
      }
      continue;
    }
    if (!command) command = token;
    else positionals.push(token);
  }
  return { command, positionals, flags };
}

function printHelp(): void {
  console.log(`harness - multi-agent workflow coordinator

Usage:
  harness run <manifest> [--repo <path>] [--state-dir <path>] [--run-id <id>]
  harness status --run-id <id> [--state-dir <path>]
  harness resume --run-id <id> [--state-dir <path>] [--manifest <path>] [--accept-manifest-change]
  harness approve --run-id <id> [--task <id>] [--by <name>] [--note <text>] [--diff-hash <hash>] [--state-dir <path>]
  harness reject --run-id <id> --task <id> --reason <text> [--by <name>] [--retry]
  harness revoke --run-id <id> --task <id> [--by <name>]
  harness verify --run-id <id> [--task <id>] [--state-dir <path>]
  harness report --run-id <id> [--state-dir <path>]
  harness result --run-id <id>
  harness handoff --run-id <id> --task <id>
  harness ledger --run-id <id>
  harness conflicts --run-id <id>
  harness resolve --run-id <id> --task <id> [--by <name>] [--abort]
  harness budget --run-id <id>
  harness budget extend --run-id <id> [--attempts n] [--cost n] [--wall-clock-ms n] --by <name>
  harness diagnose --run-id <id> [--json]
  harness export-regression --run-id <id> --out <dir>
  harness preflight <manifest>
  harness audit verify --run-id <id>
  harness audit export --run-id <id> --format jsonl|csv
  harness policy lint <manifest>
  harness demo [--scenario <name>|all]
  harness --help
`);
}

function printState(state: RunState): void {
  console.log(`run: ${state.runId}`);
  console.log(`workflow: ${state.workflowName}`);
  console.log(`status: ${state.status}`);
  for (const task of Object.values(state.tasks)) {
    const extra = task.lastError ? ` (${task.lastError})` : "";
    console.log(`- ${task.id}: ${task.status} attempts=${task.attempts}${extra}`);
  }
  if (state.pendingApprovals.length > 0) console.log(`pending approvals: ${state.pendingApprovals.join(", ")}`);
  if ((state.pendingConflicts ?? []).length > 0) console.log(`pending conflicts: ${state.pendingConflicts?.join(", ")}`);
  if (state.resultBranch) console.log(`result branch: ${state.resultBranch}`);
}

function exitFor(state: RunState): number {
  if (state.status === "completed" || state.status === "paused") return 0;
  return 2;
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
