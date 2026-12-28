import { spawn } from "node:child_process";
import { HarnessError } from "./errors.js";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface CommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export function childEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.npm_config_prefix;
  delete env.NODE_TEST_CONTEXT;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export async function runCommand(
  command: string,
  args: string[],
  options: CommandOptions,
): Promise<CommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: childEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeoutMs = options.timeoutMs ?? 0;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 1000).unref();
          }, timeoutMs)
        : undefined;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms`.trim() : stderr,
        timedOut,
      });
    });

    if (options.input !== undefined) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

export async function runShell(command: string, options: CommandOptions): Promise<CommandResult> {
  return runCommand("bash", ["-c", command], options);
}

const GIT_SAFE_CONFIG = ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

export async function git(args: string[], cwd: string, timeoutMs = 30000): Promise<string> {
  const result = await runCommand("git", [...GIT_SAFE_CONFIG, ...args], { cwd, timeoutMs });
  if (result.exitCode !== 0) {
    throw new HarnessError(
      "GIT",
      `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr || result.stdout}`.trim(),
    );
  }
  return result.stdout;
}

export async function gitAllowFail(args: string[], cwd: string): Promise<CommandResult> {
  return runCommand("git", [...GIT_SAFE_CONFIG, ...args], { cwd, timeoutMs: 30000 });
}
