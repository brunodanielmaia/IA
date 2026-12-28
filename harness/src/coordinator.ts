import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createAdapter, resolveAdapterSpec } from "./adapters/index.js";
import { approvalExpired, bindApprovals, worktreeDiffHash, writeApprovalPacket } from "./approval.js";
import { addWallClock, checkBudget, emptyBudget, extendBudget, recordAttempt, writeBudget } from "./budget.js";
import { blockedByFailure, readyTasks } from "./dag.js";
import { classifyFailure, makeDiagnosis, readDiagnosis, writeDiagnosis } from "./diagnose.js";
import { HarnessError } from "./errors.js";
import { evaluateGovernance } from "./governance.js";
import { hashCanonical } from "./hash.js";
import { buildHandoff, writeHandoff } from "./handoff.js";
import { captureConflict, revertLastMerge } from "./integration.js";
import { atomicWrite } from "./atomic.js";
import { acquireLease, leasePathFor, type LeaseHandle } from "./lease.js";
import { writeLedger, ledgerPaths } from "./ledger.js";
import { loadManifest } from "./manifest.js";
import { Mutex } from "./mutex.js";
import { lintHasErrors, lintPolicy } from "./policy-lint.js";
import { runPreflight } from "./preflight.js";
import { writeReport } from "./report.js";
import { detectStall, fingerprintAttempt } from "./stall.js";
import {
  appendAudit,
  ensureRunDir,
  finalizeAuditHead,
  loadStateOrRebuild,
  saveState,
  writePatch,
  writeTaskArtifact,
  runDir,
} from "./store.js";
import { nowIso, sleep } from "./time.js";
import type {
  Diagnosis,
  IntegrateResult,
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
  acceptManifestChange?: boolean;
}

export interface ApproveOptions {
  runId: string;
  stateDir: string;
  taskId?: string;
  by?: string;
  note?: string;
  diffHash?: string;
}

interface Runtime {
  manifest: WorkflowManifest;
  workspace: WorkspaceAdapter;
  stateMutex: Mutex;
  integrateMutex: Mutex;
  diagnoses: Diagnosis[];
  wallStarted: number;
}

export async function startRun(options: RunOptions): Promise<RunState> {
  const manifestPath = path.resolve(options.manifestPath);
  const manifest = await loadManifest(manifestPath);
  const lint = lintPolicy(manifest);
  if (lintHasErrors(lint)) {
    throw new HarnessError("POLICY", lint.filter((item) => item.severity === "error").map((item) => item.message).join("; "));
  }
  const repoPath = path.resolve(options.repoPath ?? manifest.workspace?.repo ?? process.cwd());
  const stateDir = path.resolve(options.stateDir ?? path.join(repoPath, ".harness"));
  const runId = options.runId ?? createRunId();
  const workspaceMode = manifest.workspace?.mode ?? "worktree";

  const preflight = await runPreflight({ manifest, repoPath });
  if (!preflight.ok) {
    throw new HarnessError(
      "PREFLIGHT",
      preflight.checks.filter((check) => !check.ok).map((check) => check.detail).join("; ") || "preflight failed",
    );
  }

  const tasks: Record<string, TaskState> = {};
  for (const task of manifest.tasks) {
    tasks[task.id] = { id: task.id, status: "pending", attempts: 0, previousAttempts: [], fingerprints: [] };
  }

  const resultBranch = manifest.workspace?.resultBranchName ?? `harness/${runId}/integration`;
  const state: RunState = {
    schemaVersion: 2,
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
    resultBranch,
    manifestHash: hashCanonical(manifest),
    policyHash: hashCanonical(manifest.governance ?? {}),
    budget: emptyBudget(manifest),
    tasks,
    pendingApprovals: [],
    pendingConflicts: [],
  };

  await ensureRunDir(stateDir, runId);
  return withLease(state, manifest, async () => {
    const workspace = createWorkspaceAdapter(workspaceMode);
    await workspace.prepareRun(state);
    await atomicWrite(
      path.join(runDir(state.stateDir, state.runId), "preflight.json"),
      `${JSON.stringify(preflight, null, 2)}\n`,
    );
    await persist(state, {
      type: "run.preflight_ok",
      detail: { checks: preflight.checks.length },
    });
    await persist(state, {
      type: "run.started",
      detail: {
        workflow: manifest.name,
        runId,
        manifestPath,
        repoPath,
        stateDir,
        concurrency: state.concurrency,
        workspaceMode,
        baseRef: state.baseRef,
        manifestHash: state.manifestHash,
        policyHash: state.policyHash,
        integrationBranch: state.integrationBranch,
        integrationPath: state.integrationPath,
      },
    });
    await persist(state, { type: "run.lease_acquired", detail: { pid: process.pid } });
    return execute(state, runtimeFor(manifest, workspace));
  });
}

export async function resumeRun(options: ResumeOptions): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId, options.manifestPath);
  const state = loaded.state;
  if (state.status === "completed") {
    return state;
  }
  const manifest = await loadManifest(options.manifestPath ?? state.manifestPath);
  return withLease(state, manifest, async () => {
    if (loaded.rebuilt) {
      await persist(state, { type: "run.state_rebuilt", detail: { journalSeq: state.journalSeq } });
    }
    const nextHash = hashCanonical(manifest);
    if (state.manifestHash && state.manifestHash !== nextHash) {
      if (!options.acceptManifestChange) {
        throw new HarnessError(
          "MANIFEST",
          `Manifest changed (${state.manifestHash} -> ${nextHash}). Pass --accept-manifest-change to continue.`,
        );
      }
      await persist(state, {
        type: "run.manifest_changed",
        detail: { previous: state.manifestHash, next: nextHash },
      });
      state.manifestHash = nextHash;
    }

    const workspace = createWorkspaceAdapter(state.workspaceMode);
    await workspace.restoreRun(state);
    await reattachKeptWorktrees(state, workspace);

    for (const task of Object.values(state.tasks)) {
      if (task.status === "running" || task.status === "verifying" || task.status === "interrupted") {
        if (task.checkpoint) {
          const salvaged = await workspace.salvageTaskWorkspace(state, task.id, task.checkpoint);
          if (salvaged) {
            task.workspacePath = salvaged.path;
            task.branch = salvaged.branch;
            task.status = "pending";
            task.lastError = "interrupted; salvaged checkpoint";
            await persist(state, {
              type: "task.salvaged",
              taskId: task.id,
              attempt: task.attempts,
              detail: { commit: task.checkpoint.commit },
            });
            continue;
          }
        }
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
      if (task.status === "awaiting_approval") {
        if (approvalExpired(task, manifest)) {
          task.approval = { ...(task.approval ?? { required: true, granted: false }), granted: false, decision: undefined };
          await persist(state, { type: "approval.expired", taskId: task.id });
        }
      }
    }

    const stillWaiting = Object.values(state.tasks).filter(
      (task) => task.status === "awaiting_approval" && !task.approval?.granted,
    );
    const conflicts = Object.values(state.tasks).filter((task) => task.status === "conflict");
    if (stillWaiting.length > 0) {
      state.status = "paused";
      state.pauseReason = "approval";
      state.pendingApprovals = stillWaiting.map((task) => task.id);
      await persist(state, { type: "run.paused", detail: { reason: "awaiting approval" } });
      await writeReport(state);
      return state;
    }
    if (conflicts.length > 0 && (manifest.integration?.onConflict ?? "resolve_then_escalate") !== "fail") {
      state.status = "paused";
      state.pauseReason = "conflict";
      state.pendingConflicts = conflicts.map((task) => task.id);
      await persist(state, { type: "run.paused", detail: { reason: "conflict" } });
      await writeReport(state);
      return state;
    }
    if (state.pauseReason === "budget" && state.budget && checkBudget(state.budget, manifest.budget)) {
      state.status = "paused";
      await persist(state, { type: "run.paused", detail: { reason: "budget" } });
      await writeReport(state);
      return state;
    }

    state.status = "running";
    state.pendingApprovals = [];
    state.pauseReason = undefined;
    await persist(state, { type: "run.resumed" });
    return execute(state, runtimeFor(manifest, workspace));
  });
}

export async function approveRun(options: ApproveOptions): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId);
  const state = loaded.state;
  const manifest = await loadManifest(state.manifestPath);
  return withLease(state, manifest, async () => {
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
      if (!task) throw new HarnessError("APPROVAL", `Unknown task ${taskId}`);
      if (task.status !== "awaiting_approval") {
        throw new HarnessError("APPROVAL", `Task ${taskId} is not awaiting approval`);
      }
      if (manifest.governance?.approval?.requireNote && !options.note) {
        throw new HarnessError("APPROVAL", "Approval requires a note");
      }
      let diffHash = task.approval?.diffHash;
      let treeHash = task.approval?.treeHash;
      if (task.workspacePath) {
        const hashes = await worktreeDiffHash(task.workspacePath, state.integrationBranch);
        diffHash = hashes.diffHash;
        treeHash = hashes.treeHash;
      }
      if (options.diffHash && diffHash && options.diffHash !== diffHash) {
        throw new HarnessError("APPROVAL", `Diff hash mismatch: expected ${diffHash}, got ${options.diffHash}`);
      }
      const ttl = manifest.governance?.approval?.ttlMs;
      task.approval = {
        required: true,
        granted: true,
        decision: "approved",
        ruleId: task.approval?.ruleId,
        by: options.by ?? "cli",
        note: options.note,
        at: nowIso(),
        diffHash,
        treeHash,
        expiresAt: ttl ? new Date(Date.now() + ttl).toISOString() : undefined,
        packetPath: task.approval?.packetPath,
      };
      await persist(state, {
        type: "task.approved",
        taskId,
        detail: { by: task.approval.by, note: options.note ?? "", diffHash, policyHash: state.policyHash },
      });
    }

    state.pendingApprovals = Object.values(state.tasks)
      .filter((task) => task.status === "awaiting_approval" && !task.approval?.granted)
      .map((task) => task.id);
    await writeLedger(state, manifest);
    await saveState(state);
    await writeReport(state);
    return state;
  });
}

export async function rejectRun(options: {
  runId: string;
  stateDir: string;
  taskId: string;
  by?: string;
  reason: string;
  retry?: boolean;
}): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId);
  const state = loaded.state;
  const manifest = await loadManifest(state.manifestPath);
  return withLease(state, manifest, async () => {
    const task = state.tasks[options.taskId];
    if (!task) throw new HarnessError("APPROVAL", `Unknown task ${options.taskId}`);
    const workspace = createWorkspaceAdapter(state.workspaceMode);
    if (task.workspacePath) {
      await workspace.cleanupTask(state, { taskId: task.id, path: task.workspacePath, branch: task.branch });
    }
    task.approval = {
      required: true,
      granted: false,
      decision: "rejected",
      by: options.by ?? "cli",
      rejectedReason: options.reason,
      at: nowIso(),
    };
    task.previousAttempts = [
      ...(task.previousAttempts ?? []),
      {
        attempt: task.attempts,
        outcome: "rejected",
        failureClass: "approval_rejected",
        gateFailures: [{ gate: "approval", detail: options.reason }],
      },
    ];
    task.feedback = options.reason;
    task.workspacePath = undefined;
    if (options.retry) {
      task.status = "pending";
      task.attempts = 0;
      task.checkpoint = undefined;
      task.adapterFinished = false;
    } else {
      task.status = "rejected";
      task.finishedAt = nowIso();
    }
    state.pendingApprovals = state.pendingApprovals.filter((id) => id !== options.taskId);
    await persist(state, {
      type: "task.rejected",
      taskId: options.taskId,
      detail: { by: options.by ?? "cli", reason: options.reason, retry: Boolean(options.retry) },
    });
    await writeLedger(state, manifest);
    if (!options.retry) {
      state.status = "failed";
      await persist(state, { type: "run.failed", detail: { reason: "rejected" } });
    }
    await writeReport(state);
    return state;
  });
}

export async function revokeRun(options: { runId: string; stateDir: string; taskId: string; by?: string }): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId);
  const state = loaded.state;
  const manifest = await loadManifest(state.manifestPath);
  return withLease(state, manifest, async () => {
    const task = state.tasks[options.taskId];
    if (!task?.approval?.granted) {
      throw new HarnessError("APPROVAL", `Task ${options.taskId} has no approval to revoke`);
    }
    if (task.status === "completed") {
      throw new HarnessError("APPROVAL", `Task ${options.taskId} is already integrated`);
    }
    task.approval.granted = false;
    task.approval.decision = undefined;
    task.status = "awaiting_approval";
    if (!state.pendingApprovals.includes(task.id)) state.pendingApprovals.push(task.id);
    state.status = "paused";
    state.pauseReason = "approval";
    await persist(state, { type: "approval.revoked", taskId: task.id, detail: { by: options.by ?? "cli" } });
    await writeReport(state);
    return state;
  });
}

export async function resolveRun(options: {
  runId: string;
  stateDir: string;
  taskId: string;
  by?: string;
  abort?: boolean;
}): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId);
  const state = loaded.state;
  const manifest = await loadManifest(state.manifestPath);
  return withLease(state, manifest, async () => {
    const taskState = state.tasks[options.taskId];
    const task = manifest.tasks.find((item) => item.id === options.taskId);
    if (!taskState || !task) throw new HarnessError("CONFLICT", `Unknown task ${options.taskId}`);
    const workspace = createWorkspaceAdapter(state.workspaceMode);
    await workspace.restoreRun(state);
    if (options.abort) {
      if (taskState.workspacePath) {
        await workspace.cleanupTask(state, { taskId: task.id, path: taskState.workspacePath, branch: taskState.branch });
      }
      taskState.status = "failed";
      taskState.lastError = "conflict aborted";
      state.pendingConflicts = (state.pendingConflicts ?? []).filter((id) => id !== task.id);
      await persist(state, { type: "task.failed", taskId: task.id, detail: { reason: "conflict aborted" } });
      await writeReport(state);
      return state;
    }
    if (!taskState.workspacePath) {
      throw new HarnessError("CONFLICT", `Task ${task.id} has no worktree to resolve`);
    }
    const handle = { taskId: task.id, path: taskState.workspacePath, branch: taskState.branch };
    if (await workspace.hasConflictMarkers(handle)) {
      throw new HarnessError("CONFLICT", `Task ${task.id} still has conflict markers`);
    }
    await workspace.checkpointTask(state, handle, "human-resolve");
    const runtime = runtimeFor(manifest, workspace);
    const changes = await workspace.collectChanges(handle, state.integrationBranch);
    const verification = await runVerification({
      runId: state.runId,
      task,
      attempt: taskState.attempts,
      workspacePath: handle.path,
      timeoutMs: task.timeoutMs ?? manifest.defaults?.timeoutMs ?? 30000,
      changes,
      feedback: taskState.feedback ?? "",
    });
    if (!verification.ok) {
      throw new HarnessError("CONFLICT", `Resolution failed gates: ${verification.feedback}`);
    }
    const integrated = await workspace.integrate(state, handle);
    if (integrated.kind === "conflict") {
      throw new HarnessError("CONFLICT", `Task ${task.id} still conflicts after resolution`);
    }
    await workspace.cleanupTask(state, handle);
    taskState.status = "completed";
    taskState.finishedAt = nowIso();
    taskState.workspacePath = undefined;
    taskState.acceptedCommit = integrated.kind === "integrated" ? integrated.commit : taskState.acceptedCommit;
    state.pendingConflicts = (state.pendingConflicts ?? []).filter((id) => id !== task.id);
    await persist(state, { type: "task.conflict_resolved", taskId: task.id, detail: { by: options.by ?? "human" } });
    await persist(state, { type: "task.completed", taskId: task.id });
    if ((state.pendingConflicts ?? []).length === 0 && Object.values(state.tasks).every((item) => item.status === "completed")) {
      return execute(state, runtime);
    }
    await writeReport(state);
    return state;
  });
}

export async function extendRunBudget(options: {
  runId: string;
  stateDir: string;
  attempts?: number;
  cost?: number;
  wallClockMs?: number;
  by: string;
}): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId);
  const state = loaded.state;
  const manifest = await loadManifest(state.manifestPath);
  return withLease(state, manifest, async () => {
    state.budget ??= emptyBudget(manifest);
    extendBudget(state.budget, { attempts: options.attempts, cost: options.cost, wallClockMs: options.wallClockMs });
    if (manifest.budget) {
      manifest.budget.maxAttemptsTotal = state.budget.limits.maxAttemptsTotal;
      manifest.budget.maxCostUnits = state.budget.limits.maxCostUnits;
      manifest.budget.maxWallClockMs = state.budget.limits.maxWallClockMs;
    }
    state.pauseReason = undefined;
    await persist(state, {
      type: "budget.extended",
      detail: { by: options.by, attempts: options.attempts, cost: options.cost, wallClockMs: options.wallClockMs },
    });
    await writeBudget(state);
    return state;
  });
}

export async function verifyRun(options: { runId: string; stateDir: string; taskId?: string }): Promise<RunState> {
  const loaded = await loadStateFor(options.stateDir, options.runId);
  const state = loaded.state;
  const manifest = await loadManifest(state.manifestPath);
  const tasks = options.taskId ? manifest.tasks.filter((task) => task.id === options.taskId) : manifest.tasks;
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
  runtime.wallStarted = Date.now();
  let idleCycles = 0;

  while (true) {
    if (state.budget) {
      addWallClock(state.budget, runtime.wallStarted);
      runtime.wallStarted = Date.now();
      const exhausted = checkBudget(state.budget, runtime.manifest.budget);
      if (exhausted) {
        state.budget.exhausted = exhausted;
        await persist(state, { type: "budget.exhausted", detail: { exhausted } });
        if ((runtime.manifest.budget?.onExhausted ?? "pause") === "fail") {
          for (const task of Object.values(state.tasks)) {
            if (task.status === "pending") {
              task.status = "skipped";
              runtime.diagnoses.push(makeDiagnosis(task.id, task.attempts, "budget_exhausted", ["budget"]));
            }
          }
          break;
        }
        state.status = "paused";
        state.pauseReason = "budget";
        await persist(state, { type: "run.paused", detail: { reason: "budget" } });
        await writeBudget(state);
        await writeReport(state);
        return state;
      }
    }

    const blocked = blockedByFailure(runtime.manifest.tasks, state.tasks);
    for (const taskId of blocked) {
      const taskState = state.tasks[taskId];
      if (taskState && taskState.status === "pending") {
        taskState.status = "failed";
        taskState.lastError = "blocked by failed dependency";
        taskState.finishedAt = nowIso();
        runtime.diagnoses.push(makeDiagnosis(taskId, taskState.attempts, "blocked_by_dependency", ["dependency"]));
      }
    }

    while (inFlight.size < state.concurrency) {
      const ready = launchableTasks(runtime.manifest.tasks, state.tasks).filter((task) => !inFlight.has(task.id));
      const next = ready[0];
      if (!next) break;
      const before = state.tasks[next.id]?.status;
      const promise = runTask(state, runtime, next).then(() => {
        const after = state.tasks[next.id]?.status;
        if (after === "pending" && before === "pending") {
          const taskState = state.tasks[next.id];
          if (taskState) {
            taskState.status = "failed";
            taskState.lastError = "task made no progress";
            taskState.finishedAt = nowIso();
          }
        }
      }).finally(() => {
        inFlight.delete(next.id);
      });
      inFlight.set(next.id, promise);
    }

    if (inFlight.size === 0) break;
    const snapshot = JSON.stringify(Object.values(state.tasks).map((task) => [task.id, task.status, task.attempts]));
    await Promise.race(inFlight.values());
    const nextSnapshot = JSON.stringify(Object.values(state.tasks).map((task) => [task.id, task.status, task.attempts]));
    if (snapshot === nextSnapshot) {
      idleCycles += 1;
      if (idleCycles > 20) {
        throw new HarnessError("STATE", "Coordinator made no progress");
      }
    } else {
      idleCycles = 0;
    }
  }

  if (state.budget) {
    addWallClock(state.budget, runtime.wallStarted);
    await writeBudget(state);
  }
  await writeDiagnosis(state, runtime.diagnoses);
  await writeLedger(state, runtime.manifest);

  const tasks = Object.values(state.tasks);
  const awaiting = tasks.filter((task) => task.status === "awaiting_approval" && !task.approval?.granted);
  if (awaiting.length > 0) {
    state.status = "paused";
    state.pauseReason = "approval";
    state.pendingApprovals = awaiting.map((task) => task.id);
    await persist(state, { type: "run.paused", detail: { pendingApprovals: state.pendingApprovals, reason: "approval" } });
    await writeReport(state);
    return state;
  }

  const conflicts = tasks.filter((task) => task.status === "conflict");
  if (conflicts.length > 0) {
    state.status = "paused";
    state.pauseReason = "conflict";
    state.pendingConflicts = conflicts.map((task) => task.id);
    await persist(state, { type: "run.paused", detail: { reason: "conflict", pendingConflicts: state.pendingConflicts } });
    await writeReport(state);
    return state;
  }

  if (tasks.some((task) => task.status === "denied" || task.status === "rejected")) {
    state.status = tasks.some((task) => task.status === "denied") ? "denied" : "failed";
    await persist(state, { type: state.status === "denied" ? "run.denied" : "run.failed" });
    await finishRun(state, runtime);
    return state;
  }

  if (tasks.every((task) => task.status === "completed")) {
    state.status = "completed";
    state.resultCommit = await runtime.workspace.resultCommit(state);
    await persist(state, {
      type: "run.completed",
      detail: { resultBranch: state.resultBranch, resultCommit: state.resultCommit },
    });
    await finishRun(state, runtime);
    return state;
  }

  state.status = "failed";
  await persist(state, { type: "run.failed" });
  await finishRun(state, runtime);
  return state;
}

async function finishRun(state: RunState, runtime: Runtime): Promise<void> {
  const keep = runtime.manifest.workspace?.keepResultBranch !== false;
  await runtime.workspace.cleanupRun(state, { keepResultBranch: keep });
  state.resultCommit = (await runtime.workspace.resultCommit(state)) ?? state.resultCommit;
  await finalizeAuditHead(state);
  await writeReport(state);
}

async function runTask(state: RunState, runtime: Runtime, task: TaskSpec): Promise<void> {
  const taskState = state.tasks[task.id];
  if (!taskState) throw new HarnessError("STATE", `Missing state for task ${task.id}`);

  if (taskState.approval?.granted) {
    if (!taskState.workspacePath) {
      const salvaged = await runtime.workspace.salvageTaskWorkspace(state, task.id, taskState.checkpoint, { reset: false });
      if (salvaged) {
        taskState.workspacePath = salvaged.path;
        taskState.branch = salvaged.branch;
      }
    }
    if (taskState.workspacePath) {
      await finishApprovedTask(state, runtime, task, taskState);
      return;
    }
  }

  const retries = task.retries ?? runtime.manifest.defaults?.retries ?? 0;
  const timeoutMs = task.timeoutMs ?? runtime.manifest.defaults?.timeoutMs ?? 30000;
  const maxAttempts = Math.min(
    retries + 1,
    task.budget?.maxAttemptsPerTask ?? runtime.manifest.budget?.maxAttemptsPerTask ?? retries + 1,
  );

  while (taskState.attempts < maxAttempts || (taskState.checkpoint && taskState.lastError === "interrupted; salvaged checkpoint")) {
    const salvaging = Boolean(taskState.checkpoint && taskState.workspacePath && taskState.lastError === "interrupted; salvaged checkpoint");
    if (!salvaging) {
      taskState.attempts += 1;
    } else {
      taskState.lastError = undefined;
    }
    if (state.budget) {
      recordAttempt(state.budget, task, task.costUnits ?? 1);
    }
    taskState.status = "running";
    taskState.startedAt = taskState.startedAt ?? nowIso();
    if (!salvaging) taskState.lastError = undefined;
    await persist(state, { type: "task.started", taskId: task.id, attempt: taskState.attempts, detail: { attempt: taskState.attempts } }, runtime);

    let handle: WorkspaceHandle | undefined;
    let stopCheckpoint: (() => void) | undefined;
    try {
      if (salvaging) {
        handle = await runtime.workspace.salvageTaskWorkspace(state, task.id, taskState.checkpoint);
      }
      if (!handle) {
        handle = await runtime.workspace.createTaskWorkspace(state, task.id);
      }
      taskState.workspacePath = handle.path;
      taskState.branch = handle.branch;
      await persist(state, { type: "task.workspace", taskId: task.id, detail: { path: handle.path } }, runtime);

      const handoffEnabled = runtime.manifest.handoff?.enabled !== false;
      let handoffPath: string | undefined;
      let handoffMarkdownPath: string | undefined;
      if (handoffEnabled) {
        const packet = buildHandoff({ state, manifest: runtime.manifest, task, attempt: taskState.attempts });
        const written = await writeHandoff(state, packet);
        handoffPath = written.jsonPath;
        handoffMarkdownPath = written.markdownPath;
        await persist(state, { type: "task.handoff_written", taskId: task.id, attempt: taskState.attempts, detail: { path: handoffPath } }, runtime);
      }

      const pre = evaluateGovernance(runtime.manifest, task, { files: [], patch: "" });
      if (pre.action === "deny" && (task.operations?.length ?? 0) > 0) {
        runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "policy_denied", [pre.reason]));
        await denyTask(state, runtime, taskState, handle, pre.reason, pre.ruleId);
        return;
      }

      const adapterAlreadyFinished = salvaging && Boolean(taskState.adapterFinished);
      if (!adapterAlreadyFinished) {
        const adapterSpec = resolveAdapterSpec(task.adapter, runtime.manifest.adapter);
        const adapter = createAdapter(adapterSpec);
        const prompt = task.prompt ?? adapterSpec.prompt ?? task.name ?? task.id;
        const checkpointMode = task.checkpoint ?? runtime.manifest.defaults?.checkpoint ?? "on_attempt_end";
        if (checkpointMode === "interval") {
          stopCheckpoint = startIntervalCheckpoint(
            state,
            runtime,
            handle,
            task.checkpointIntervalMs ?? runtime.manifest.defaults?.checkpointIntervalMs ?? 500,
          );
        }
        const usageFile = path.join(runDir(state.stateDir, state.runId), "tasks", task.id, "usage.json");
        const output = await adapter.run({
          runId: state.runId,
          taskId: task.id,
          attempt: taskState.attempts,
          workspacePath: handle.path,
          prompt,
          feedback: taskState.feedback ?? "",
          timeoutMs,
          spec: adapterSpec,
          handoffPath,
          handoffMarkdownPath,
          ledgerPath: ledgerPaths(state).json,
          usageFile,
        });
        stopCheckpoint?.();
        taskState.output = output;
        await writeTaskArtifact(state, task.id, `attempt-${taskState.attempts}.json`, `${JSON.stringify(output, null, 2)}\n`);
        await applyUsage(state, task, usageFile, output.stdout);

        if (!output.ok) {
          const failureClass = classifyFailure({ exitCode: output.exitCode, stderr: output.stderr, timedOut: output.exitCode === 124 });
          runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, failureClass, [output.stderr || output.stdout]));
          taskState.lastError = output.stderr || output.stdout || "adapter failed";
          taskState.feedback = taskState.lastError;
          const changes = await runtime.workspace.collectChanges(handle, state.integrationBranch);
          const patchPath = await writePatch(state, task.id, changes.patch, taskState.attempts);
          taskState.previousAttempts = [
            ...(taskState.previousAttempts ?? []),
            { attempt: taskState.attempts, outcome: "adapter_failed", failureClass, gateFailures: [], patchPath },
          ];
          await persist(state, { type: "task.adapter_failed", taskId: task.id, detail: { attempt: taskState.attempts, error: taskState.lastError } }, runtime);
          await runtime.workspace.cleanupTask(state, handle);
          if (await maybeStall(state, runtime, task, taskState, changes.patch, taskState.lastError)) return;
          if (taskState.attempts >= maxAttempts) {
            taskState.status = "failed";
            taskState.finishedAt = nowIso();
            await persist(state, { type: "task.failed", taskId: task.id }, runtime);
            return;
          }
          continue;
        }
        taskState.adapterFinished = true;
      }

      const checkpoint = await runtime.workspace.checkpointTask(state, handle, "attempt-end");
      if (checkpoint) {
        taskState.checkpoint = checkpoint;
        await writeTaskArtifact(state, task.id, "checkpoints.json", `${JSON.stringify([checkpoint], null, 2)}\n`);
        await persist(state, { type: "task.checkpoint", taskId: task.id, attempt: taskState.attempts, detail: { commit: checkpoint.commit, treeHash: checkpoint.treeHash } }, runtime);
      }

      taskState.status = "verifying";
      await persist(state, { type: "task.verifying", taskId: task.id }, runtime);
      const changes = await runtime.workspace.collectChanges(handle, state.integrationBranch);
      taskState.changedFiles = changes.files;
      taskState.patchPath = await writePatch(state, task.id, changes.patch);
      await writePatch(state, task.id, changes.patch, taskState.attempts);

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
      if (verification.flaky) {
        runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "flaky_gate", verification.records.map((item) => item.detail)));
        await persist(state, { type: "task.gate_flaky", taskId: task.id, detail: { records: verification.records } }, runtime);
      }
      if (!verification.ok) {
        const failureClass = verification.environmentError ? "environment_error" : verification.flaky ? "flaky_gate" : "verification_failed";
        runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, failureClass, [verification.feedback]));
        taskState.lastError = verification.feedback;
        taskState.feedback = verification.feedback;
        taskState.previousAttempts = [
          ...(taskState.previousAttempts ?? []),
          {
            attempt: taskState.attempts,
            outcome: "verify_failed",
            failureClass,
            gateFailures: verification.records.filter((item) => !item.ok).map((item) => ({ gate: item.gate, detail: item.detail })),
            patchPath: taskState.patchPath,
          },
        ];
        await persist(state, { type: "task.verify_failed", taskId: task.id, detail: { attempt: taskState.attempts, feedback: verification.feedback } }, runtime);
        await runtime.workspace.cleanupTask(state, handle);
        taskState.workspacePath = undefined;
        taskState.checkpoint = undefined;
        taskState.adapterFinished = false;
        if (await maybeStall(state, runtime, task, taskState, changes.patch, verification.feedback)) return;
        if (taskState.attempts >= maxAttempts) {
          taskState.status = "failed";
          taskState.finishedAt = nowIso();
          await persist(state, { type: "task.failed", taskId: task.id }, runtime);
          return;
        }
        continue;
      }

      const decision = evaluateGovernance(runtime.manifest, task, changes);
      await persist(state, { type: "task.governance", taskId: task.id, detail: { action: decision.action, reason: decision.reason, policyHash: state.policyHash } }, runtime);

      if (decision.action === "deny") {
        runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "policy_denied", [decision.reason]));
        await denyTask(state, runtime, taskState, handle, decision.reason, decision.ruleId);
        return;
      }

      if (decision.action === "require_approval" && !taskState.approval?.granted) {
        await pauseForApproval(state, runtime, task, taskState, handle, decision.reason, decision.ruleId);
        return;
      }

      const integrated = await integrateTask(state, runtime, task, taskState, handle);
      if (integrated) return;
    } catch (error) {
      stopCheckpoint?.();
      taskState.lastError = error instanceof Error ? error.message : String(error);
      taskState.feedback = taskState.lastError;
      if (handle) await runtime.workspace.cleanupTask(state, handle);
      if (taskState.attempts >= maxAttempts) {
        taskState.status = "failed";
        taskState.finishedAt = nowIso();
        runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "agent_error", [taskState.lastError]));
        await persist(state, { type: "task.failed", taskId: task.id, detail: { error: taskState.lastError } }, runtime);
        return;
      }
    }
  }
}

async function integrateTask(
  state: RunState,
  runtime: Runtime,
  task: TaskSpec,
  taskState: TaskState,
  handle: WorkspaceHandle,
): Promise<boolean> {
  const box: { result: IntegrateResult } = { result: { kind: "noop" } };
  await runtime.integrateMutex.run(async () => {
    box.result = await runtime.workspace.integrate(state, handle);
  });
  const result = box.result;

  if (result.kind === "conflict") {
    await captureConflict(state, handle, result);
    runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "integration_conflict", result.files));
    await persist(state, { type: "task.conflict", taskId: task.id, detail: { files: result.files } }, runtime);
    const policy = runtime.manifest.integration?.onConflict ?? "resolve_then_escalate";
    if (policy === "fail") {
      taskState.status = "failed";
      taskState.lastError = `conflict in ${result.files.join(", ")}`;
      await persist(state, { type: "task.failed", taskId: task.id }, runtime);
      return true;
    }
    if (policy === "resolve_then_escalate") {
      const resolved = await tryResolveConflict(state, runtime, task, taskState, handle, result.files);
      if (resolved) return false;
    }
    taskState.status = "conflict";
    taskState.workspacePath = handle.path;
    taskState.branch = handle.branch;
    await persist(state, { type: "task.conflict_escalated", taskId: task.id }, runtime);
    return true;
  }

  if (result.kind === "integrated" && (runtime.manifest.integration?.verifyAfterMerge?.length ?? 0) > 0 && state.integrationPath) {
    const post = await runVerification({
      runId: state.runId,
      task: { id: `${task.id}:post-merge`, verify: runtime.manifest.integration?.verifyAfterMerge },
      attempt: taskState.attempts,
      workspacePath: state.integrationPath,
      timeoutMs: task.timeoutMs ?? 30000,
      changes: { files: taskState.changedFiles ?? [], patch: "" },
      feedback: "",
    });
    if (!post.ok) {
      await revertLastMerge(state);
      runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "post_merge_regression", [post.feedback]));
      await persist(state, { type: "task.post_merge_regression", taskId: task.id, detail: { feedback: post.feedback } }, runtime);
      taskState.status = "conflict";
      taskState.workspacePath = handle.path;
      taskState.lastError = "post_merge_verification_failed";
      return true;
    }
  }

  await runtime.workspace.cleanupTask(state, handle);
  taskState.status = "completed";
  taskState.finishedAt = nowIso();
  taskState.workspacePath = undefined;
  taskState.acceptedCommit = result.kind === "integrated" ? result.commit : taskState.acceptedCommit;
  await persist(state, { type: "task.integrated", taskId: task.id, detail: { commit: taskState.acceptedCommit } }, runtime);
  await persist(state, { type: "task.completed", taskId: task.id, detail: { files: taskState.changedFiles } }, runtime);
  await writeLedger(state, runtime.manifest);
  return false;
}

async function tryResolveConflict(
  state: RunState,
  runtime: Runtime,
  task: TaskSpec,
  taskState: TaskState,
  handle: WorkspaceHandle,
  files: string[],
): Promise<boolean> {
  const max = runtime.manifest.integration?.maxResolutionAttempts ?? 1;
  for (let attempt = 1; attempt <= max; attempt += 1) {
    await runtime.workspace.mergeIntegrationIntoTask(state, handle);
    const packet = buildHandoff({
      state,
      manifest: runtime.manifest,
      task,
      attempt: taskState.attempts,
      openDecisions: files.map((file) => `merge conflict in ${file} awaiting resolution`),
    });
    const written = await writeHandoff(state, packet);
    const resolver = resolveAdapterSpec(task.resolver ?? task.adapter, runtime.manifest.adapter);
    const adapter = createAdapter(resolver);
    await adapter.run({
      runId: state.runId,
      taskId: task.id,
      attempt: taskState.attempts,
      workspacePath: handle.path,
      prompt: `Resolve conflict markers in: ${files.join(", ")}`,
      feedback: taskState.feedback ?? "",
      timeoutMs: task.timeoutMs ?? 30000,
      spec: resolver,
      handoffPath: written.jsonPath,
      handoffMarkdownPath: written.markdownPath,
      ledgerPath: ledgerPaths(state).json,
    });
    if (await runtime.workspace.hasConflictMarkers(handle)) {
      continue;
    }
    await runtime.workspace.checkpointTask(state, handle, "conflict-resolved");
    const changes = await runtime.workspace.collectChanges(handle, state.integrationBranch);
    const verification = await runVerification({
      runId: state.runId,
      task,
      attempt: taskState.attempts,
      workspacePath: handle.path,
      timeoutMs: task.timeoutMs ?? 30000,
      changes,
      feedback: "",
    });
    if (!verification.ok) continue;
    const integratedBox: { result: IntegrateResult } = { result: { kind: "noop" } };
    await runtime.integrateMutex.run(async () => {
      integratedBox.result = await runtime.workspace.integrate(state, handle);
    });
    const integrated = integratedBox.result;
    if (integrated.kind !== "conflict") {
      await persist(state, { type: "task.conflict_resolved", taskId: task.id, detail: { attempt } }, runtime);
      await runtime.workspace.cleanupTask(state, handle);
      taskState.status = "completed";
      taskState.finishedAt = nowIso();
      taskState.workspacePath = undefined;
      taskState.acceptedCommit = integrated.kind === "integrated" ? integrated.commit : taskState.acceptedCommit;
      await persist(state, { type: "task.completed", taskId: task.id }, runtime);
      return true;
    }
  }
  return false;
}

async function finishApprovedTask(state: RunState, runtime: Runtime, task: TaskSpec, taskState: TaskState): Promise<void> {
  if (!taskState.workspacePath) {
    throw new HarnessError("STATE", `Approved task ${task.id} is missing its workspace`);
  }
  if (approvalExpired(taskState, runtime.manifest)) {
    taskState.approval = { ...(taskState.approval ?? { required: true, granted: false }), granted: false };
    taskState.status = "awaiting_approval";
    await persist(state, { type: "approval.expired", taskId: task.id }, runtime);
    return;
  }
  if (bindApprovals(runtime.manifest) && taskState.approval?.diffHash) {
    const current = await worktreeDiffHash(taskState.workspacePath, state.integrationBranch);
    if (current.diffHash !== taskState.approval.diffHash) {
      taskState.approval.granted = false;
      taskState.status = "awaiting_approval";
      if (!state.pendingApprovals.includes(task.id)) state.pendingApprovals.push(task.id);
      await persist(state, { type: "approval.invalidated_content_changed", taskId: task.id, detail: { previous: taskState.approval.diffHash, current: current.diffHash } }, runtime);
      return;
    }
  }
  const handle: WorkspaceHandle = { taskId: task.id, path: taskState.workspacePath, branch: taskState.branch };
  await integrateTask(state, runtime, task, taskState, handle);
}

async function pauseForApproval(
  state: RunState,
  runtime: Runtime,
  task: TaskSpec,
  taskState: TaskState,
  handle: WorkspaceHandle,
  reason: string,
  ruleId?: string,
): Promise<void> {
  const packet = await writeApprovalPacket({ state, task, taskState, reason, ruleId });
  taskState.status = "awaiting_approval";
  taskState.workspacePath = handle.path;
  taskState.branch = handle.branch;
  taskState.approval = { required: true, granted: false, ruleId, packetPath: packet.markdownPath, diffHash: packet.diffHash };
  taskState.lastError = reason;
  if (!state.pendingApprovals.includes(taskState.id)) state.pendingApprovals.push(taskState.id);
  await persist(state, { type: "task.awaiting_approval", taskId: taskState.id, detail: { reason, ruleId, diffHash: packet.diffHash } }, runtime);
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

async function maybeStall(
  state: RunState,
  runtime: Runtime,
  task: TaskSpec,
  taskState: TaskState,
  patch: string,
  failure: string,
): Promise<boolean> {
  taskState.fingerprints = [...(taskState.fingerprints ?? []), fingerprintAttempt(task.id, taskState.attempts, patch, failure)];
  const stall = detectStall(taskState, runtime.manifest.stall);
  if (!stall.stalled) return false;
  taskState.status = "stalled";
  taskState.finishedAt = nowIso();
  taskState.lastError = stall.reason;
  runtime.diagnoses.push(makeDiagnosis(task.id, taskState.attempts, "stalled", [stall.reason ?? "stalled"]));
  await persist(state, { type: "task.stalled", taskId: task.id, detail: { reason: stall.reason } }, runtime);
  return true;
}

function startIntervalCheckpoint(state: RunState, runtime: Runtime, handle: WorkspaceHandle, intervalMs: number): () => void {
  let stopped = false;
  const loop = async (): Promise<void> => {
    while (!stopped) {
      await sleep(intervalMs);
      if (stopped) break;
      try {
        const checkpoint = await runtime.workspace.checkpointTask(state, handle, "interval");
        if (checkpoint) {
          const taskState = state.tasks[handle.taskId];
          if (taskState) taskState.checkpoint = checkpoint;
          await persist(state, { type: "task.checkpoint", taskId: handle.taskId, detail: { commit: checkpoint.commit, label: "interval" } }, runtime);
        }
      } catch {
        // keep polling
      }
    }
  };
  void loop();
  return () => {
    stopped = true;
  };
}

async function applyUsage(state: RunState, task: TaskSpec, usageFile: string, stdout: string): Promise<void> {
  if (!state.budget) return;
  let extra = 0;
  try {
    const raw = JSON.parse(await readFile(usageFile, "utf8")) as { costUnits?: number };
    extra = raw.costUnits ?? 0;
  } catch {
    const match = stdout.match(/HARNESS_USAGE\s+(\{.*\})/);
    if (match?.[1]) {
      try {
        extra = (JSON.parse(match[1]) as { costUnits?: number }).costUnits ?? 0;
      } catch {
        extra = 0;
      }
    }
  }
  if (extra > 0) {
    state.budget.costUnitsUsed += extra;
    const per = state.budget.perTask?.[task.id];
    if (per) per.costUnits += extra;
  }
}

async function persist(
  state: RunState,
  event: { type: string; taskId?: string; attempt?: number; detail?: Record<string, unknown> },
  runtime?: Runtime,
): Promise<void> {
  const write = async (): Promise<void> => {
    await appendAudit(state, event);
    await saveState(state);
  };
  if (runtime) await runtime.stateMutex.run(write);
  else await write();
}

function launchableTasks(tasks: TaskSpec[], states: Record<string, TaskState>): TaskSpec[] {
  const approved = tasks.filter((task) => {
    const state = states[task.id];
    return state?.status === "awaiting_approval" && Boolean(state.approval?.granted);
  });
  return [...approved, ...readyTasks(tasks, states)];
}

function runtimeFor(manifest: WorkflowManifest, workspace: WorkspaceAdapter): Runtime {
  return {
    manifest,
    workspace,
    stateMutex: new Mutex(),
    integrateMutex: new Mutex(),
    diagnoses: [],
    wallStarted: Date.now(),
  };
}

async function reattachKeptWorktrees(state: RunState, workspace: WorkspaceAdapter): Promise<void> {
  for (const task of Object.values(state.tasks)) {
    if (task.status !== "awaiting_approval" && task.status !== "conflict") continue;
    const salvaged = await workspace.salvageTaskWorkspace(state, task.id, task.checkpoint, { reset: false });
    if (salvaged) {
      task.workspacePath = salvaged.path;
      task.branch = salvaged.branch;
    }
  }
}

async function withLease<T>(state: RunState, manifest: WorkflowManifest, fn: () => Promise<T>): Promise<T> {
  await ensureRunDir(state.stateDir, state.runId);
  const acquired = await acquireLease({
    runId: state.runId,
    leasePath: leasePathFor(runDir(state.stateDir, state.runId)),
    ttlMs: manifest.lease?.ttlMs,
    heartbeatMs: manifest.lease?.heartbeatMs,
  });
  if (acquired.takenOver) {
    await appendAudit(state, { type: "run.lease_taken_over", detail: { pid: process.pid } });
  }
  const release = (): void => {
    void acquired.handle.release();
  };
  process.once("SIGINT", release);
  process.once("SIGTERM", release);
  try {
    return await fn();
  } finally {
    process.removeListener("SIGINT", release);
    process.removeListener("SIGTERM", release);
    await acquired.handle.release();
  }
}

async function loadStateFor(stateDir: string, runId: string, manifestPath?: string) {
  let resolvedManifest = manifestPath;
  if (!resolvedManifest) {
    try {
      const preview = await loadStateOrRebuild(stateDir, runId);
      resolvedManifest = preview.state.manifestPath;
    } catch {
      const { readJournal } = await import("./audit-chain.js");
      const { auditPath } = await import("./store.js");
      const events = await readJournal(auditPath(stateDir, runId));
      const started = events.find((event) => event.type === "run.started");
      if (typeof started?.detail?.manifestPath === "string") {
        resolvedManifest = started.detail.manifestPath;
      }
    }
  }
  const manifest = resolvedManifest ? await loadManifest(resolvedManifest) : undefined;
  return loadStateOrRebuild(stateDir, runId, manifest);
}

function createRunId(): string {
  return `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

export { readDiagnosis };
