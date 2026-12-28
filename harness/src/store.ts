import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { HarnessError } from "./errors.js";
import { nowIso } from "./time.js";
import type { AuditEvent, RunState } from "./types.js";

export function runDir(stateDir: string, runId: string): string {
  return path.join(stateDir, "runs", runId);
}

export function statePath(stateDir: string, runId: string): string {
  return path.join(runDir(stateDir, runId), "state.json");
}

export function auditPath(stateDir: string, runId: string): string {
  return path.join(runDir(stateDir, runId), "audit.jsonl");
}

export async function ensureRunDir(stateDir: string, runId: string): Promise<string> {
  const dir = runDir(stateDir, runId);
  await mkdir(path.join(dir, "tasks"), { recursive: true });
  await mkdir(path.join(dir, "patches"), { recursive: true });
  await mkdir(path.join(dir, "workspaces"), { recursive: true });
  return dir;
}

export async function saveState(state: RunState): Promise<void> {
  state.updatedAt = nowIso();
  await ensureRunDir(state.stateDir, state.runId);
  const target = statePath(state.stateDir, state.runId);
  const tmp = `${target}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await writeFile(target, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function loadState(stateDir: string, runId: string): Promise<RunState> {
  try {
    const raw = await readFile(statePath(stateDir, runId), "utf8");
    return JSON.parse(raw) as RunState;
  } catch (error) {
    throw new HarnessError(
      "STATE",
      `Unable to load run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function appendAudit(state: RunState, event: Omit<AuditEvent, "ts" | "runId">): Promise<void> {
  await ensureRunDir(state.stateDir, state.runId);
  const record: AuditEvent = {
    ts: nowIso(),
    runId: state.runId,
    ...event,
  };
  await appendFile(auditPath(state.stateDir, state.runId), `${JSON.stringify(record)}\n`, "utf8");
}

export async function readAudit(stateDir: string, runId: string): Promise<AuditEvent[]> {
  try {
    const raw = await readFile(auditPath(stateDir, runId), "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as AuditEvent);
  } catch {
    return [];
  }
}

export async function writeTaskArtifact(
  state: RunState,
  taskId: string,
  name: string,
  contents: string,
): Promise<string> {
  const dir = path.join(runDir(state.stateDir, state.runId), "tasks", taskId);
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, name);
  await writeFile(target, contents, "utf8");
  return target;
}

export async function writePatch(state: RunState, taskId: string, patch: string): Promise<string> {
  const target = path.join(runDir(state.stateDir, state.runId), "patches", `${taskId}.patch`);
  await writeFile(target, patch, "utf8");
  return target;
}
