#!/usr/bin/env node
import path from "node:path";
import { approveRun, resumeRun, startRun, verifyRun } from "./coordinator.js";
import { runDemo } from "./demo.js";
import { HarnessError } from "./errors.js";
import { writeReport } from "./report.js";
import { loadState } from "./store.js";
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
      case "verify":
        return await cmdVerify(parsed);
      case "report":
        return await cmdReport(parsed);
      case "demo":
        return await cmdDemo();
      default:
        console.error(`Unknown command: ${parsed.command}`);
        printHelp();
        return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    return error instanceof HarnessError ? 2 : 1;
  }
}

async function cmdRun(parsed: ParsedArgs): Promise<number> {
  const manifestPath = parsed.positionals[0];
  if (!manifestPath) {
    throw new HarnessError("CLI", "run requires a workflow manifest path");
  }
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
  return 0;
}

async function cmdResume(parsed: ParsedArgs): Promise<number> {
  const runId = requireRunId(parsed);
  const stateDir = resolveStateDir(parsed);
  const state = await resumeRun({
    runId,
    stateDir,
    manifestPath: stringFlag(parsed, "manifest"),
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
  const failed = Object.values(state.tasks).some((task) =>
    (task.verification ?? []).some((record) => !record.ok),
  );
  return failed ? 2 : 0;
}

async function cmdReport(parsed: ParsedArgs): Promise<number> {
  const state = await loadFromFlags(parsed);
  const written = await writeReport(state);
  console.log(written.markdownPath);
  return 0;
}

async function cmdDemo(): Promise<number> {
  const state = await runDemo();
  printState(state);
  console.log(`demo repo: ${state.repoPath}`);
  return exitFor(state);
}

async function loadFromFlags(parsed: ParsedArgs): Promise<RunState> {
  return loadState(resolveStateDir(parsed), requireRunId(parsed));
}

function resolveStateDir(parsed: ParsedArgs): string {
  return path.resolve(stringFlag(parsed, "state-dir") ?? path.join(process.cwd(), ".harness"));
}

function requireRunId(parsed: ParsedArgs): string {
  const runId = stringFlag(parsed, "run-id") ?? parsed.positionals[0];
  if (!runId) {
    throw new HarnessError("CLI", "this command requires --run-id");
  }
  return runId;
}

function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === "string" ? value : undefined;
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
      if (!next || next.startsWith("-")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
      continue;
    }
    if (!command) {
      command = token;
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function printHelp(): void {
  console.log(`harness - multi-agent workflow coordinator

Usage:
  harness run <manifest> [--repo <path>] [--state-dir <path>] [--run-id <id>]
  harness status --run-id <id> [--state-dir <path>]
  harness resume --run-id <id> [--state-dir <path>] [--manifest <path>]
  harness approve --run-id <id> [--task <id>] [--by <name>] [--note <text>] [--state-dir <path>]
  harness verify --run-id <id> [--task <id>] [--state-dir <path>]
  harness report --run-id <id> [--state-dir <path>]
  harness demo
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
  if (state.pendingApprovals.length > 0) {
    console.log(`pending approvals: ${state.pendingApprovals.join(", ")}`);
  }
}

function exitFor(state: RunState): number {
  if (state.status === "completed" || state.status === "paused") {
    return 0;
  }
  return 2;
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
