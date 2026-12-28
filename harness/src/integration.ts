import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { git, gitAllowFail } from "./exec.js";
import { runDir } from "./store.js";
import { nowIso } from "./time.js";
import type { ConflictRecord, IntegrateResult, RunState, WorkspaceHandle } from "./types.js";

export async function captureConflict(
  state: RunState,
  handle: WorkspaceHandle,
  result: Extract<IntegrateResult, { kind: "conflict" }>,
): Promise<ConflictRecord> {
  const record: ConflictRecord = {
    taskId: handle.taskId,
    files: result.files,
    detectedAt: nowIso(),
    integrationHead: result.integrationHead,
    taskCommit: result.taskCommit,
    resolutions: [],
    status: "open",
  };
  const dir = path.join(runDir(state.stateDir, state.runId), "conflicts");
  await atomicWrite(path.join(dir, `${handle.taskId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  await atomicWrite(path.join(dir, `${handle.taskId}.patch`), result.conflictPatchPath ? await readIfFile(result.conflictPatchPath) : "");
  return record;
}

async function readIfFile(filePath: string): Promise<string> {
  try {
    const { readFile } = await import("node:fs/promises");
    return await readFile(filePath, "utf8");
  } catch {
    return filePath;
  }
}

export async function writeConflictPatch(state: RunState, taskId: string, patch: string): Promise<string> {
  const target = path.join(runDir(state.stateDir, state.runId), "conflicts", `${taskId}.patch`);
  await atomicWrite(target, patch);
  return target;
}

export async function integrationHead(state: RunState): Promise<string> {
  if (!state.integrationPath) return "";
  const result = await gitAllowFail(["rev-parse", "HEAD"], state.integrationPath);
  return result.stdout.trim();
}

export async function revertLastMerge(state: RunState): Promise<void> {
  if (!state.integrationPath) return;
  await git(["revert", "-m", "1", "--no-edit", "HEAD"], state.integrationPath);
}

export async function conflictedFiles(cwd: string): Promise<string[]> {
  const result = await gitAllowFail(["diff", "--name-only", "--diff-filter=U"], cwd);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}
