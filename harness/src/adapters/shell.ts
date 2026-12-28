import { childEnv, runCommand, runShell } from "../exec.js";
import type { AdapterContext, AdapterResult, AgentAdapter } from "../types.js";

export class ShellAdapter implements AgentAdapter {
  readonly type = "shell" as const;

  async run(context: AdapterContext): Promise<AdapterResult> {
    const started = Date.now();
    const command = context.spec.command;
    if (!command) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "shell adapter requires command",
        durationMs: Date.now() - started,
      };
    }
    const env = buildEnv(context);
    const result = context.spec.args
      ? await runCommand(command, interpolateArgs(context.spec.args, context), {
          cwd: context.workspacePath,
          env,
          timeoutMs: context.timeoutMs,
        })
      : await runShell(interpolate(command, context), {
          cwd: context.workspacePath,
          env,
          timeoutMs: context.timeoutMs,
        });
    return {
      ok: result.exitCode === 0,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - started,
    };
  }
}

export class CliAdapter implements AgentAdapter {
  readonly type = "cli" as const;

  async run(context: AdapterContext): Promise<AdapterResult> {
    const started = Date.now();
    const command = resolveCliCommand(context);
    const env = buildEnv(context);
    const result = await runShell(command, {
      cwd: context.workspacePath,
      env,
      timeoutMs: context.timeoutMs,
    });
    return {
      ok: result.exitCode === 0,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - started,
    };
  }
}

function resolveCliCommand(context: AdapterContext): string {
  if (context.spec.command) {
    return interpolate(context.spec.command, context);
  }
  const prompt = shellQuote(context.prompt);
  switch (context.spec.cli) {
    case "claude":
      return `claude -p ${prompt}`;
    case "codex":
      return `codex exec ${prompt}`;
    case "grok":
      return `grok ${prompt}`;
    case "cursor":
      return `cursor-agent -p ${prompt}`;
    default:
      throw new Error("cli adapter requires command or a known cli name");
  }
}

function buildEnv(context: AdapterContext): NodeJS.ProcessEnv {
  return {
    ...childEnv(context.spec.env),
    HARNESS_RUN_ID: context.runId,
    HARNESS_TASK_ID: context.taskId,
    HARNESS_ATTEMPT: String(context.attempt),
    HARNESS_WORKSPACE: context.workspacePath,
    HARNESS_PROMPT: context.prompt,
    HARNESS_FEEDBACK: context.feedback,
    HARNESS_HANDOFF: context.handoffPath ?? "",
    HARNESS_HANDOFF_MD: context.handoffMarkdownPath ?? "",
    HARNESS_LEDGER: context.ledgerPath ?? "",
    HARNESS_USAGE_FILE: context.usageFile ?? "",
  };
}

function interpolate(command: string, context: AdapterContext): string {
  return command
    .replaceAll("$HARNESS_PROMPT", context.prompt)
    .replaceAll("$HARNESS_FEEDBACK", context.feedback)
    .replaceAll("$HARNESS_WORKSPACE", context.workspacePath)
    .replaceAll("$HARNESS_TASK_ID", context.taskId)
    .replaceAll("$HARNESS_RUN_ID", context.runId);
}

function interpolateArgs(args: string[], context: AdapterContext): string[] {
  return args.map((arg) => interpolate(arg, context));
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
