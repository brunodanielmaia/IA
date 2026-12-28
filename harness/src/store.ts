import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWrite, removeStaleTemps } from "./atomic.js";
import { appendJournalEvent, readJournal, writeAuditHead, verifyChain } from "./audit-chain.js";
import { HarnessError } from "./errors.js";
import { nowIso } from "./time.js";
import type { AuditEvent, JournalEvent, RunState, WorkflowManifest } from "./types.js";

export function runDir(stateDir: string, runId: string): string {
  return path.join(stateDir, "runs", runId);
}

export function statePath(stateDir: string, runId: string): string {
  return path.join(runDir(stateDir, runId), "state.json");
}

export function auditPath(stateDir: string, runId: string): string {
  return path.join(runDir(stateDir, runId), "audit.jsonl");
}

export function auditHeadPath(stateDir: string, runId: string): string {
  return path.join(runDir(stateDir, runId), "audit.head");
}

export async function ensureRunDir(stateDir: string, runId: string): Promise<string> {
  const dir = runDir(stateDir, runId);
  await mkdir(path.join(dir, "tasks"), { recursive: true });
  await mkdir(path.join(dir, "patches"), { recursive: true });
  await mkdir(path.join(dir, "workspaces"), { recursive: true });
  await mkdir(path.join(dir, "approvals"), { recursive: true });
  await mkdir(path.join(dir, "conflicts"), { recursive: true });
  await removeStaleTemps(dir, "state.json");
  return dir;
}

export async function saveState(state: RunState): Promise<void> {
  state.updatedAt = nowIso();
  state.schemaVersion = 2;
  await ensureRunDir(state.stateDir, state.runId);
  await atomicWrite(statePath(state.stateDir, state.runId), `${JSON.stringify(state, null, 2)}\n`);
}

export async function loadState(stateDir: string, runId: string): Promise<RunState> {
  try {
    const raw = await readFile(statePath(stateDir, runId), "utf8");
    const parsed = JSON.parse(raw) as RunState;
    return upgradeState(parsed);
  } catch (error) {
    throw new HarnessError(
      "STATE",
      `Unable to load run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function loadStateOrRebuild(
  stateDir: string,
  runId: string,
  manifest?: WorkflowManifest,
): Promise<{ state: RunState; rebuilt: boolean }> {
  try {
    const raw = await readFile(statePath(stateDir, runId), "utf8");
    const parsed = upgradeState(JSON.parse(raw) as RunState);
    const events = await readJournal(auditPath(stateDir, runId));
    const lastSeq = events[events.length - 1]?.seq ?? 0;
    if ((parsed.journalSeq ?? 0) < lastSeq && manifest) {
      const rebuilt = rebuildStateFromJournal(events, parsed, manifest);
      return { state: rebuilt, rebuilt: true };
    }
    return { state: parsed, rebuilt: false };
  } catch {
    const events = await readJournal(auditPath(stateDir, runId));
    if (events.length === 0 || !manifest) {
      throw new HarnessError("STATE", `Unable to load or rebuild run ${runId}`);
    }
    return { state: rebuildStateFromJournal(events, undefined, manifest), rebuilt: true };
  }
}

export function upgradeState(state: RunState): RunState {
  if (!state.schemaVersion) {
    state.schemaVersion = 1;
  }
  if (!state.pendingApprovals) {
    state.pendingApprovals = [];
  }
  return state;
}

export function rebuildStateFromJournal(
  events: JournalEvent[],
  previous: RunState | undefined,
  manifest: WorkflowManifest,
): RunState {
  const started = events.find((event) => event.type === "run.started");
  const detail = started?.detail ?? {};
  const tasks: RunState["tasks"] = {};
  for (const task of manifest.tasks) {
    tasks[task.id] = previous?.tasks[task.id] ?? { id: task.id, status: "pending", attempts: 0 };
    if (!previous) {
      tasks[task.id] = { id: task.id, status: "pending", attempts: 0 };
    }
  }

  const state: RunState = previous
    ? { ...previous, tasks: { ...previous.tasks } }
    : {
        schemaVersion: 2,
        runId: String(detail.runId ?? events[0]?.runId ?? ""),
        workflowName: String(detail.workflow ?? manifest.name),
        manifestPath: String(detail.manifestPath ?? ""),
        repoPath: String(detail.repoPath ?? ""),
        stateDir: String(detail.stateDir ?? ""),
        status: "running",
        createdAt: started?.ts ?? nowIso(),
        updatedAt: nowIso(),
        concurrency: Number(detail.concurrency ?? manifest.concurrency ?? 2),
        workspaceMode: (detail.workspaceMode as RunState["workspaceMode"]) ?? manifest.workspace?.mode ?? "worktree",
        baseRef: String(detail.baseRef ?? manifest.workspace?.baseRef ?? "HEAD"),
        tasks,
        pendingApprovals: [],
      };

  if (!previous) {
    state.tasks = tasks;
  }

  for (const event of events) {
    applyEvent(state, event);
  }
  state.journalSeq = events[events.length - 1]?.seq ?? 0;
  state.schemaVersion = 2;
  return state;
}

function applyEvent(state: RunState, event: JournalEvent): void {
  const task = event.taskId ? state.tasks[event.taskId] : undefined;
  switch (event.type) {
    case "run.started":
      state.status = "running";
      if (typeof event.detail?.manifestHash === "string") state.manifestHash = event.detail.manifestHash;
      if (typeof event.detail?.policyHash === "string") state.policyHash = event.detail.policyHash;
      if (typeof event.detail?.integrationBranch === "string") state.integrationBranch = event.detail.integrationBranch;
      if (typeof event.detail?.integrationPath === "string") state.integrationPath = event.detail.integrationPath;
      break;
    case "run.paused":
      state.status = "paused";
      if (event.detail?.reason === "budget") state.pauseReason = "budget";
      else if (event.detail?.reason === "conflict") state.pauseReason = "conflict";
      else state.pauseReason = "approval";
      break;
    case "run.resumed":
      state.status = "running";
      state.pauseReason = undefined;
      break;
    case "run.completed":
      state.status = "completed";
      if (typeof event.detail?.resultBranch === "string") state.resultBranch = event.detail.resultBranch;
      if (typeof event.detail?.resultCommit === "string") state.resultCommit = event.detail.resultCommit;
      break;
    case "run.failed":
      state.status = "failed";
      break;
    case "run.denied":
      state.status = "denied";
      break;
    case "task.started":
      if (task) {
        task.status = "running";
        if (typeof event.attempt === "number") task.attempts = event.attempt;
        else if (typeof event.detail?.attempt === "number") task.attempts = event.detail.attempt;
      }
      break;
    case "task.checkpoint":
      if (task && typeof event.detail?.commit === "string") {
        task.checkpoint = {
          taskId: task.id,
          attempt: event.attempt ?? task.attempts,
          commit: event.detail.commit,
          treeHash: String(event.detail.treeHash ?? ""),
          at: event.ts,
        };
      }
      break;
    case "task.verifying":
      if (task) {
        task.status = "verifying";
        task.adapterFinished = true;
      }
      break;
    case "task.awaiting_approval":
      if (task) {
        task.status = "awaiting_approval";
        task.approval = { required: true, granted: false, ruleId: event.detail?.ruleId as string | undefined };
        if (!state.pendingApprovals.includes(task.id)) state.pendingApprovals.push(task.id);
      }
      break;
    case "task.approved":
      if (task) {
        task.approval = {
          required: true,
          granted: true,
          decision: "approved",
          by: String(event.detail?.by ?? "cli"),
          at: event.ts,
          diffHash: event.detail?.diffHash as string | undefined,
        };
        state.pendingApprovals = state.pendingApprovals.filter((id) => id !== task.id);
      }
      break;
    case "task.completed":
      if (task) {
        task.status = "completed";
        task.finishedAt = event.ts;
        if (Array.isArray(event.detail?.files)) task.changedFiles = event.detail.files as string[];
      }
      break;
    case "task.failed":
      if (task) {
        task.status = "failed";
        task.finishedAt = event.ts;
      }
      break;
    case "task.denied":
      if (task) {
        task.status = "denied";
        task.finishedAt = event.ts;
      }
      break;
    case "task.conflict":
      if (task) task.status = "conflict";
      break;
    case "task.stalled":
      if (task) task.status = "stalled";
      break;
    case "task.rejected":
      if (task) task.status = "rejected";
      break;
    case "task.salvaged":
      if (task) task.status = "interrupted";
      break;
    default:
      break;
  }
}

export async function appendAudit(
  state: RunState,
  event: Omit<AuditEvent, "ts" | "runId">,
): Promise<JournalEvent> {
  await ensureRunDir(state.stateDir, state.runId);
  const sealed = await appendJournalEvent(auditPath(state.stateDir, state.runId), {
    runId: state.runId,
    type: event.type,
    taskId: event.taskId,
    attempt: event.attempt,
    detail: event.detail,
  });
  state.journalSeq = sealed.seq;
  return sealed;
}

export async function readAudit(stateDir: string, runId: string): Promise<AuditEvent[]> {
  return readJournal(auditPath(stateDir, runId));
}

export async function finalizeAuditHead(state: RunState): Promise<void> {
  const events = await readJournal(auditPath(state.stateDir, state.runId));
  await writeAuditHead(auditHeadPath(state.stateDir, state.runId), verifyChain(events));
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
  await atomicWrite(target, contents);
  return target;
}

export async function writePatch(state: RunState, taskId: string, patch: string, attempt?: number): Promise<string> {
  const name = attempt === undefined ? `${taskId}.patch` : `${taskId}.attempt-${attempt}.patch`;
  const target = path.join(runDir(state.stateDir, state.runId), "patches", name);
  await atomicWrite(target, patch);
  return target;
}
