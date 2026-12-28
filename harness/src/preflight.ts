import { access } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { gitAllowFail, runCommand } from "./exec.js";
import { lintHasErrors, lintPolicy } from "./policy-lint.js";
import { runDir } from "./store.js";
import type { PolicyLintFinding, RunState, WorkflowManifest } from "./types.js";

const BUILTINS = new Set([
  "if", "then", "else", "fi", "for", "while", "do", "done", "case", "esac",
  "test", "[", "true", "false", "echo", "printf", "cd", "exit", "export",
  ":", ".", "source", "command", "builtin", "!", "{", "}",
]);

export interface PreflightResult {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  lint: PolicyLintFinding[];
}

export async function runPreflight(options: {
  manifest: WorkflowManifest;
  repoPath: string;
  state?: RunState;
}): Promise<PreflightResult> {
  const checks: PreflightResult["checks"] = [];
  const gitVersion = await runCommand("git", ["--version"], { cwd: options.repoPath, timeoutMs: 5000 });
  checks.push({
    name: "git",
    ok: gitVersion.exitCode === 0,
    detail: gitVersion.exitCode === 0 ? gitVersion.stdout.trim() : "git is not available",
  });

  const inside = await gitAllowFail(["rev-parse", "--is-inside-work-tree"], options.repoPath);
  const head = await gitAllowFail(["rev-parse", "HEAD"], options.repoPath);
  checks.push({
    name: "repository",
    ok: inside.stdout.trim() === "true" && head.exitCode === 0,
    detail: head.exitCode === 0 ? `HEAD ${head.stdout.trim()}` : "repository needs at least one commit",
  });

  if ((options.manifest.workspace?.mode ?? "worktree") === "worktree" && head.exitCode === 0) {
    const probe = path.join(options.repoPath, `.harness-preflight-${process.pid}`);
    const added = await gitAllowFail(["worktree", "add", "--detach", probe, "HEAD"], options.repoPath);
    if (added.exitCode === 0) {
      await gitAllowFail(["worktree", "remove", "--force", probe], options.repoPath);
    }
    checks.push({
      name: "worktree",
      ok: added.exitCode === 0,
      detail: added.exitCode === 0 ? "probe worktree created and removed" : added.stderr || added.stdout,
    });
  }

  for (const task of options.manifest.tasks) {
    for (const gate of task.verify ?? []) {
      if (gate.command) {
        const exe = firstExecutable(gate.command);
        if (exe) {
          const found = await commandExists(exe, options.repoPath);
          checks.push({
            name: `gate:${task.id}:${exe}`,
            ok: found,
            detail: found ? `${exe} found` : `${exe} is not on PATH`,
          });
        }
      }
    }
    const adapter = task.adapter ?? options.manifest.adapter;
    if (adapter?.type === "shell" && adapter.command) {
      const exe = firstExecutable(adapter.command);
      if (exe) {
        const found = await commandExists(exe, options.repoPath);
        checks.push({
          name: `adapter:${task.id}:${exe}`,
          ok: found,
          detail: found ? `${exe} found` : `${exe} is not on PATH`,
        });
      }
    }
  }

  if (options.manifest.budget) {
    const budget = options.manifest.budget;
    const valid =
      (budget.maxWallClockMs === undefined || budget.maxWallClockMs > 0) &&
      (budget.maxAttemptsTotal === undefined || budget.maxAttemptsTotal > 0) &&
      (budget.maxCostUnits === undefined || budget.maxCostUnits > 0);
    checks.push({ name: "budget", ok: valid, detail: valid ? "budget values valid" : "budget values must be positive" });
  }

  const lint = lintPolicy(options.manifest);
  const ok = checks.every((check) => check.ok) && !lintHasErrors(lint);
  const result = { ok, checks, lint };
  if (options.state) {
    await atomicWrite(path.join(runDir(options.state.stateDir, options.state.runId), "preflight.json"), `${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
}

function firstExecutable(command: string): string | undefined {
  const token = command.trim().split(/\s+/)[0];
  if (!token || BUILTINS.has(token) || token.includes("=") || token.startsWith("$")) {
    return undefined;
  }
  return token.replace(/^['"]|['"]$/g, "");
}

async function commandExists(command: string, cwd: string): Promise<boolean> {
  if (command.includes("/")) {
    try {
      await access(path.resolve(cwd, command));
      return true;
    } catch {
      return false;
    }
  }
  const result = await runCommand("bash", ["-c", `command -v ${shellQuote(command)}`], { cwd, timeoutMs: 5000 });
  return result.exitCode === 0;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
