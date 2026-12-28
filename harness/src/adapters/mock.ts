import { mkdir, rm, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { runShell } from "../exec.js";
import { sleep } from "../time.js";
import type { AdapterContext, AdapterResult, AgentAdapter, MockAction } from "../types.js";

export class MockAdapter implements AgentAdapter {
  readonly type = "mock" as const;

  async run(context: AdapterContext): Promise<AdapterResult> {
    const started = Date.now();
    const spec = context.spec;
    if (spec.delayMs && spec.delayMs > 0) {
      await sleep(spec.delayMs);
    }

    if (spec.failUntilAttempt !== undefined && context.attempt <= spec.failUntilAttempt) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: spec.failWith ?? `mock adapter failed on attempt ${context.attempt}`,
        durationMs: Date.now() - started,
      };
    }

    const stdout: string[] = [];
    try {
      for (const action of spec.actions ?? []) {
        const output = await applyAction(context.workspacePath, action, context.timeoutMs);
        if (output) {
          stdout.push(output);
        }
      }
    } catch (error) {
      return {
        ok: false,
        exitCode: 1,
        stdout: stdout.join("\n"),
        stderr: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      };
    }

    return {
      ok: true,
      exitCode: 0,
      stdout: stdout.join("\n"),
      stderr: "",
      durationMs: Date.now() - started,
    };
  }
}

async function applyAction(workspacePath: string, action: MockAction, timeoutMs: number): Promise<string> {
  if ("write" in action) {
    const target = resolveInside(workspacePath, action.write);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, action.content, "utf8");
    return `wrote ${action.write}`;
  }
  if ("append" in action) {
    const target = resolveInside(workspacePath, action.append);
    await mkdir(path.dirname(target), { recursive: true });
    await appendFile(target, action.content, "utf8");
    return `appended ${action.append}`;
  }
  if ("mkdir" in action) {
    await mkdir(resolveInside(workspacePath, action.mkdir), { recursive: true });
    return `mkdir ${action.mkdir}`;
  }
  if ("remove" in action) {
    await rm(resolveInside(workspacePath, action.remove), { recursive: true, force: true });
    return `removed ${action.remove}`;
  }
  if ("run" in action) {
    const result = await runShell(action.run, { cwd: workspacePath, timeoutMs });
    if (result.exitCode !== 0) {
      throw new Error(`command failed: ${action.run}\n${result.stderr || result.stdout}`);
    }
    return result.stdout.trim();
  }
  if ("sleepMs" in action) {
    await sleep(action.sleepMs);
    return `slept ${action.sleepMs}ms`;
  }
  throw new Error("Unknown mock action");
}

function resolveInside(root: string, relative: string): string {
  const target = path.resolve(root, relative);
  const normalizedRoot = path.resolve(root);
  if (target !== normalizedRoot && !target.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error(`Path escapes workspace: ${relative}`);
  }
  return target;
}
