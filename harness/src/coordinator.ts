import { randomBytes } from "node:crypto";
import path from "node:path";
import { createAdapter, resolveAdapterSpec } from "./adapters/index.js";
import { blockedByFailure, readyTasks } from "./dag.js";
import { HarnessError } from "./errors.js";
import { evaluateGovernance } from "./governance.js";
import { loadManifest } from "./manifest.js";
import { Mutex } from "./mutex.js";
import { writeReport } from "./report.js";
import {
  appendAudit,
  ensureRunDir,
  loadState,
  saveState,
  writePatch,
  writeTaskArtifact,
} from "./store.js";
import { nowIso } from "./time.js";
import type {
  RunState,
  TaskSpec,
  TaskState,
  WorkflowManifest,
  WorkspaceAdapter,
  WorkspaceHandle,
} from "./types.js";
import { runVerification } from "./verify.js";
import { createWorkspaceAdapter } from "./workspace.js";

export interface RunOptions {
  manifestPath: string;
  repoPath?: string;
  stateDir?: string;
  runId?: string;
}

export interface ResumeOptions {
  runId: string;
  stateDir: string;
  manifestPath?: string;
}

export interface ApproveOptions {
  runId: string;
  stateDir: string;
  taskId?: string;
  by?: string;
  note?: string;
}

interface Runtime {
  manifest: WorkflowManifest;
  workspace: WorkspaceAdapter;
  stateMutex: Mutex;
  integrateMutex: Mutex;
}

export async function startRun(options: RunOptions): Promise<RunState> {
  const manifestPath = path.resolve(options.manifestPath);
  const manifest = await loadManifest(manifestPath);
  const repoPath = path.resolve(options.repoPath ?? manifest.workspace?.repo ?? process.cwd());
  const stateDir = path.resolve(options.stateDir ?? path.join(repoPath, ".harness"));
  const runId = options.runId ?? createRunId();
  const workspaceMode = manifest.workspace?.mode ?? "worktree";

  const tasks: Record<string, TaskState> = {};
  for (const task of manifest.tasks) {
    tasks[task.id] = { id: task.id, status: "pending", attempts: 0 };
  }

  const state: RunState = {
    runId,
    workflowName: manifest.name,
    manifestPath,
    repoPath,
    stateDir,
    status: "running",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    concurrency: manifest.concurrency ?? 2,
    workspaceMode,
    baseRef: manifest.workspace?.baseRef ?? "HEAD",
    tasks,
    pendingApprovals: [],
  };

  await ensureRunDir(stateDir, runId);
  const workspace = createWorkspaceAdapter(workspaceMode);
  await workspace.prepareRun(state);
  await persist(state, { type: "run.started", detail: { workflow: manifest.name } });
  return execute(state, { manifest, workspace, stateMutex: new Mutex(), integrateMutex: new Mutex() });
}

export async function resumeRun(options: ResumeOptions): Promise<RunState> {
  const state = await loadState(options.stateDir, options.runId);
  if (state.status === "completed") {
    return state;
  }
  const manifest = await loadManifest(options.manifestPath ?? state.manifestPath);
  const workspace = createWorkspaceAdapter(state.workspaceMode);
  await workspace.restoreRun(state);

  for (const task of Object.values(state.tasks)) {
    if (task.status === "running" || task.status === "verifying") {
      task.status = "pending";
      task.lastError = "interrupted before checkpoint completion";
    }
    if (task.status === "failed" || task.status === "denied") {
      const spec = manifest.tasks.find((item) => item.id === task.id);
      const retries = spec?.retries ?? manifest.defaults?.retries ?? 0;
      if (task.status === "failed" && task.attempts <= retries) {
        task.status = "pending";
      }
    }
  }

  const stillWaiting = Object.values(state.tasks).filter(
    (task) => task.status === "awaiting_approval" && !task.approval?.granted,
  );
  if (stillWaiting.length > 0) {
    state.status = "paused";
    state.pendingApprovals = stillWaiting.map((task) => task.id);
    await persist(state, { type: "run.paused", detail: { reason: "awaiting approval" } });
    await writeReport(state);
    return state;
  }

  state.status = "running";
  state.pendingApprovals = [];
  await persist(state, { type: "run.resumed" });
  return execute(state, { manifest, workspace, stateMutex: new Mutex(), integrateMutex: new Mutex() });
}

export async function approveRun(options: ApproveOptions): Promise<RunState> {
  const state = await loadState(options.stateDir, options.runId);
  const targets = options.taskId
    ? [options.taskId]
    : state.pendingApprovals.length > 0
      ? [...state.pendingApprovals]
      : Object.values(state.tasks)
          .filter((task) => task.status === "awaiting_approval")
          .map((task) => task.id);

  if (targets.length === 0) {
    throw new HarnessError("APPROVAL", `Run ${options.runId} has no pending approvals`);
  }

  for (const taskId of targets) {
    const task = state.tasks[taskId];
    if (!task) {
      throw new HarnessError("APPROVAL", `Unknown task ${taskId}`);
    }
    if (task.status !== "awaiting_approval") {
      throw new HarnessError("APPROVAL", `Task ${taskId} is not awaiting approval`);
    }
    task.approval = {
      required: true,
      granted: true,
      ruleId: task.approval?.ruleId,
      by: options.by ?? "cli",
      note: options.note,
      at: nowIso(),
    };
    await appendAudit(state, {
      type: "task.approved",
      taskId,
      detail: { by: task.approval.by, note: options.note ?? "" },
    });
  }

  state.pendingApprovals = Object.values(state.tasks)
    .filter((task) => task.status === "awaiting_approval" && !task.approval?.granted)
    .map((task) => task.id);
  await saveState(state);
  await writeReport(state);
  return state;
}

export async function verifyRun(options: {
  runId: string;
  stateDir: string;
  taskId?: string;
}): Promise<RunState> {
  const state = await loadState(options.stateDir, options.runId);
  const manifest = await loadManifest(state.manifestPath);
  const tasks = options.taskId
    ? manifest.tasks.filter((task) => task.id === options.taskId)
    : manifest.tasks;
  if (options.taskId && tasks.length === 0) {
    throw new HarnessError("VERIFY", `Unknown task ${options.taskId}`);
  }

  for (const task of tasks) {
    const taskState = state.tasks[task.id];
    if (!taskState) continue;
    const workspacePath = taskState.workspacePath ?? state.integrationPath ?? state.repoPath;
    const result = await runVerification({
      runId: state.runId,
      task,
      attempt: Math.max(taskState.attempts, 1),
      workspacePath,
      timeoutMs: task.timeoutMs ?? manifest.defaults?.timeoutMs ?? 30000,
      changes: { files: taskState.changedFiles ?? [], patch: "" },
      feedback: taskState.feedback ?? "",
    });
    taskState.verification = result.records;
    await appendAudit(state, {
      type: result.ok ? "task.verify_ok" : "task.verify_failed",
      taskId: task.id,
      detail: { records: result.records },
    });
  }
  await saveState(state);
  await writeReport(state);
  return state;
}

async function execute(state: RunState, runtime: Runtime): Promise<RunState> {
  const inFlight = new Map<string, Promise<void>>();

  while (true) {
    const blocked = blockedByFailure(runtime.manifest.tasks, state.tasks);
    for (const taskId of blocked) {
      const taskState = state.tasks[taskId];
      if (taskState && taskState.status === "pending") {
        taskState.status = "failed";
        taskState.lastError = "blocked by failed dependency";
        taskState.finishedAt = nowIso();
      }
    }

    while (inFlight.size < state.concurrency) {
      const ready = launchableTasks(runtime.manifest.tasks, state.tasks).filter((task) => !inFlight.has(task.id));
      const next = ready[0];
      if (!next) {
        break;
      }
      const promise = runTask(state, runtime, next).finally(() => {
        inFlight.delete(next.id);
      });
      inFlight.set(next.id, promise);
    }

    if (inFlight.size === 0) {
      break;
    }
    await Promise.race(inFlight.values());
  }

  const tasks = Object.values(state.tasks);
  const awaiting = tasks.filter((task) => task.status === "awaiting_approval" && !task.approval?.granted);
  if (awaiting.length > 0) {
    state.status = "paused";
    state.pendingApprovals = awaiting.map((task) => task.id);
    await persist(state, { type: "run.paused", detail: { pendingApprovals: state.pendingApprovals } });
    await writeReport(state);
    return state;
  }

  if (tasks.some((task) => task.status === "denied")) {
    state.status = "denied";
    await persist(state, { type: "run.denied" });
    await runtime.workspace.cleanupRun(state);
    await writeReport(state);
    return state;
  }

  if (tasks.every((task) => task.status === "completed")) {
    state.status = "completed";
    await persist(state, { type: "run.completed" });
    await runtime.workspace.cleanupRun(state);
    await writeReport(state);
    return state;
  }

  state.status = "failed";
  await persist(state, { type: "run.failed" });
  await writeReport(state);
  return state;
}

async function runTask(state: RunState, runtime: Runtime, task: TaskSpec): Promise<void> {
  const taskState = state.tasks[task.id];
  if (!taskState) {
    throw new HarnessError("STATE", `Missing state for task ${task.id}`);
  }

  if (taskState.approval?.granted && taskState.workspacePath) {
    await finishApprovedTask(state, runtime, task, taskState);
    return;
  }

  const retries = task.retries ?? runtime.manifest.defaults?.retries ?? 0;
  const timeoutMs = task.timeoutMs ?? runtime.manifest.defaults?.timeoutMs ?? 30000;
  const maxAttempts = retries + 1;

  while (taskState.attempts < maxAttempts) {
    taskState.attempts += 1;
    taskState.status = "running";
    taskState.startedAt = taskState.startedAt ?? nowIso();
    taskState.lastError = undefined;
    await persist(state, { type: "task.started", taskId: task.id, detail: { attempt: taskState.attempts } }, runtime);

    let handle: WorkspaceHandle | undefined;
    try {
      handle = await runtime.workspace.createTaskWorkspace(state, task.id);
      taskState.workspacePath = handle.path;
      taskState.branch = handle.branch;
      await persist(state, { type: "task.workspace", taskId: task.id, detail: { path: handle.path } }, runtime);

      const pre = evaluateGovernance(runtime.manifest, task, { files: [], patch: "" });
      if (pre.action === "deny" && (task.operations?.length ?? 0) > 0) {
        await denyTask(state, runtime, taskState, handle, pre.reason, pre.ruleId);
        return;
      }

      const adapterSpec = resolveAdapterSpec(task.adapter, runtime.manifest.adapter);
      const adapter = createAdapter(adapterSpec);
      const prompt = task.prompt ?? adapterSpec.prompt ?? task.name ?? task.id;
      const output = await adapter.run({
        runId: state.runId,
        taskId: task.id,
        attempt: taskState.attempts,
        workspacePath: handle.path,
        prompt,
        feedback: taskState.feedback ?? "",
        timeoutMs,
        spec: adapterSpec,
      });
      taskState.output = output;
      await writeTaskArtifact(state, task.id, `attempt-${taskState.attempts}.json`, `${JSON.stringify(output, null, 2)}\n`);

      if (!output.ok) {
        taskState.lastError = output.stderr || output.stdout || "adapter failed";
        taskState.feedback = taskState.lastError;
        await persist(
          state,
          { type: "task.adapter_failed", taskId: task.id, detail: { attempt: taskState.attempts, error: taskState.lastError } },
          runtime,
        );
        await runtime.workspace.cleanupTask(state, handle);
        if (taskState.attempts >= maxAttempts) {
          taskState.status = "failed";
          taskState.finishedAt = nowIso();
          await persist(state, { type: "task.failed", taskId: task.id }, runtime);
          return;
        }
        continue;
      }

      taskState.status = "verifying";
      await persist(state, { type: "task.verifying", taskId: task.id }, runtime);
      const changes = await runtime.workspace.collectChanges(handle);
      taskState.changedFiles = changes.files;
      taskState.patchPath = await writePatch(state, task.id, changes.patch);

      const verification = await runVerification({
        runId: state.runId,
        task,
        attempt: taskState.attempts,
        workspacePath: handle.path,
        timeoutMs,
        changes,
        feedback: taskState.feedback ?? "",
      });
      taskState.verification = verification.records;
      if (!verification.ok) {
        taskState.lastError = verification.feedback;
        taskState.feedback = verification.feedback;
        await persist(
          state,
          {
            type: "task.verify_failed",
            taskId: task.id,
            detail: { attempt: taskState.attempts, feedback: verification.feedback },
          },
          runtime,
        );
        await runtime.workspace.cleanupTask(state, handle);
        if (taskState.attempts >= maxAttempts) {
          taskState.status = "failed";
          taskState.finishedAt = nowIso();
          await persist(state, { type: "task.failed", taskId: task.id }, runtime);
          return;
        }
        continue;
      }

      const decision = evaluateGovernance(runtime.manifest, task, changes);
      await persist(
        state,
        { type: "task.governance", taskId: task.id, detail: { action: decision.action, reason: decision.reason } },
        runtime,
      );

      if (decision.action === "deny") {
        await denyTask(state, runtime, taskState, handle, decision.reason, decision.ruleId);
        return;
      }

      if (decision.action === "require_approval" && !taskState.approval?.granted) {
        await pauseForApproval(state, runtime, taskState, handle, decision.reason, decision.ruleId);
        return;
      }

      await runtime.integrateMutex.run(async () => {
        await runtime.workspace.integrate(state, handle as WorkspaceHandle);
      });
      await runtime.workspace.cleanupTask(state, handle);
      taskState.status = "completed";
      taskState.finishedAt = nowIso();
      taskState.workspacePath = undefined;
      await persist(state, { type: "task.completed", taskId: task.id, detail: { files: changes.files } }, runtime);
      return;
    } catch (error) {
      taskState.lastError = error instanceof Error ? error.message : String(error);
      taskState.feedback = taskState.lastError;
      if (handle) {
        await runtime.workspace.cleanupTask(state, handle);
      }
      if (taskState.attempts >= maxAttempts) {
        taskState.status = "failed";
        taskState.finishedAt = nowIso();
        await persist(state, { type: "task.failed", taskId: task.id, detail: { error: taskState.lastError } }, runtime);
        return;
      }
    }
  }
}

async function finishApprovedTask(
  state: RunState,
  runtime: Runtime,
  task: TaskSpec,
  taskState: TaskState,
): Promise<void> {
  if (!taskState.workspacePath) {
    throw new HarnessError("STATE", `Approved task ${task.id} is missing its workspace`);
  }
  const handle: WorkspaceHandle = {
    taskId: task.id,
    path: taskState.workspacePath,
    branch: taskState.branch,
  };
  await runtime.integrateMutex.run(async () => {
    await runtime.workspace.integrate(state, handle);
  });
  await runtime.workspace.cleanupTask(state, handle);
  taskState.status = "completed";
  taskState.finishedAt = nowIso();
  taskState.workspacePath = undefined;
  await persist(state, { type: "task.completed", taskId: task.id, detail: { approved: true } }, runtime);
}

async function pauseForApproval(
  state: RunState,
  runtime: Runtime,
  taskState: TaskState,
  handle: WorkspaceHandle,
  reason: string,
  ruleId?: string,
): Promise<void> {
  taskState.status = "awaiting_approval";
  taskState.workspacePath = handle.path;
  taskState.branch = handle.branch;
  taskState.approval = { required: true, granted: false, ruleId };
  taskState.lastError = reason;
  if (!state.pendingApprovals.includes(taskState.id)) {
    state.pendingApprovals.push(taskState.id);
  }
  await persist(state, { type: "task.awaiting_approval", taskId: taskState.id, detail: { reason, ruleId } }, runtime);
}

async function denyTask(
  state: RunState,
  runtime: Runtime,
  taskState: TaskState,
  handle: WorkspaceHandle,
  reason: string,
  ruleId?: string,
): Promise<void> {
  await runtime.workspace.cleanupTask(state, handle);
  taskState.status = "denied";
  taskState.finishedAt = nowIso();
  taskState.lastError = reason;
  taskState.workspacePath = undefined;
  await persist(state, { type: "task.denied", taskId: taskState.id, detail: { reason, ruleId } }, runtime);
}

async function persist(
  state: RunState,
  event: { type: string; taskId?: string; detail?: Record<string, unknown> },
  runtime?: Runtime,
): Promise<void> {
  const write = async (): Promise<void> => {
    await saveState(state);
    await appendAudit(state, event);
  };
  if (runtime) {
    await runtime.stateMutex.run(write);
  } else {
    await write();
  }
}

function launchableTasks(tasks: TaskSpec[], states: Record<string, TaskState>): TaskSpec[] {
  const approved = tasks.filter((task) => {
    const state = states[task.id];
    return state?.status === "awaiting_approval" && Boolean(state.approval?.granted);
  });
  return [...approved, ...readyTasks(tasks, states)];
}

function createRunId(): string {
  return `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}
