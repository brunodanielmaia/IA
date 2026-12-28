export type PolicyAction = "allow" | "require_approval" | "deny";

export type WorkspaceMode = "worktree" | "directory";

export type AdapterType = "mock" | "shell" | "cli";

export type TaskStatus =
  | "pending"
  | "running"
  | "verifying"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "denied"
  | "conflict"
  | "interrupted"
  | "stalled"
  | "rejected"
  | "skipped";

export type RunStatus = "running" | "paused" | "completed" | "failed" | "denied";

export type PauseReason = "approval" | "conflict" | "budget";

export type CheckpointMode = "on_attempt_end" | "interval";

export type ConflictPolicy = "fail" | "escalate" | "resolve_then_escalate";

export type FlakePolicy = "fail" | "pass_if_any" | "rerun_gate_only";

export type StallAction = "stop_retrying" | "fail";

export type BudgetExhaustedAction = "pause" | "fail";

export type FailureClass =
  | "agent_error"
  | "agent_timeout"
  | "verification_failed"
  | "flaky_gate"
  | "environment_error"
  | "integration_conflict"
  | "post_merge_regression"
  | "policy_denied"
  | "approval_rejected"
  | "budget_exhausted"
  | "stalled"
  | "interrupted"
  | "blocked_by_dependency";

export type EtclovgLayer = "E" | "T" | "C" | "L" | "O" | "V" | "G";

export type MockAction =
  | { write: string; content: string }
  | { append: string; content: string }
  | { mkdir: string }
  | { remove: string }
  | { run: string }
  | { sleepMs: number };

export interface AdapterSpec {
  type: AdapterType;
  command?: string;
  args?: string[];
  prompt?: string;
  delayMs?: number;
  actions?: MockAction[];
  failUntilAttempt?: number;
  failWith?: string;
  env?: Record<string, string>;
  cli?: "claude" | "codex" | "grok" | "cursor" | "custom";
}

export interface VerifyGate {
  type: "command" | "files" | "diff" | "reviewer";
  command?: string;
  required?: string[];
  forbidden?: string[];
  maxFiles?: number;
  adapter?: AdapterSpec;
  timeoutMs?: number;
  flakeReruns?: number;
  flakePolicy?: FlakePolicy;
}

export interface GovernanceRule {
  id: string;
  action: PolicyAction;
  paths?: string[];
  operations?: string[];
  tasks?: string[];
}

export interface BudgetSpec {
  maxWallClockMs?: number;
  maxAttemptsTotal?: number;
  maxAttemptsPerTask?: number;
  maxCostUnits?: number;
  onExhausted?: BudgetExhaustedAction;
}

export interface StallSpec {
  sameDiffRepeats?: number;
  sameFailureRepeats?: number;
  action?: StallAction;
}

export interface TaskSpec {
  id: string;
  name?: string;
  dependsOn?: string[];
  timeoutMs?: number;
  retries?: number;
  adapter?: AdapterSpec;
  resolver?: AdapterSpec;
  verify?: VerifyGate[];
  operations?: string[];
  prompt?: string;
  handoffNotes?: string[];
  costUnits?: number;
  checkpoint?: CheckpointMode;
  checkpointIntervalMs?: number;
  budget?: BudgetSpec;
}

export interface WorkflowManifest {
  name: string;
  goal?: string;
  version?: number;
  concurrency?: number;
  workspace?: {
    mode?: WorkspaceMode;
    repo?: string;
    baseRef?: string;
    keepResultBranch?: boolean;
    resultBranchName?: string;
  };
  adapter?: AdapterSpec;
  defaults?: {
    timeoutMs?: number;
    retries?: number;
    checkpoint?: CheckpointMode;
    checkpointIntervalMs?: number;
  };
  governance?: {
    default?: PolicyAction;
    rules?: GovernanceRule[];
    approval?: {
      ttlMs?: number;
      bindToDiff?: boolean;
      requireNote?: boolean;
    };
  };
  handoff?: {
    enabled?: boolean;
  };
  integration?: {
    onConflict?: ConflictPolicy;
    maxResolutionAttempts?: number;
    verifyAfterMerge?: VerifyGate[];
  };
  budget?: BudgetSpec;
  stall?: StallSpec;
  lease?: {
    ttlMs?: number;
    heartbeatMs?: number;
  };
  tasks: TaskSpec[];
}

export interface AdapterContext {
  runId: string;
  taskId: string;
  attempt: number;
  workspacePath: string;
  prompt: string;
  feedback: string;
  timeoutMs: number;
  spec: AdapterSpec;
  handoffPath?: string;
  handoffMarkdownPath?: string;
  ledgerPath?: string;
  usageFile?: string;
}

export interface AdapterResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface AgentAdapter {
  readonly type: AdapterType;
  run(context: AdapterContext): Promise<AdapterResult>;
}

export interface VerificationRecord {
  gate: VerifyGate["type"];
  ok: boolean;
  detail: string;
  durationMs: number;
  flakeReruns?: number;
  flaky?: boolean;
  exitCode?: number;
}

export interface TaskApproval {
  required: boolean;
  granted: boolean;
  ruleId?: string;
  by?: string;
  note?: string;
  at?: string;
  decision?: "approved" | "rejected";
  diffHash?: string;
  treeHash?: string;
  expiresAt?: string;
  packetPath?: string;
  rejectedReason?: string;
}

export interface TaskCheckpoint {
  taskId: string;
  attempt: number;
  commit: string;
  treeHash: string;
  at: string;
  label?: string;
}

export interface PreviousAttempt {
  attempt: number;
  outcome: "adapter_failed" | "verify_failed" | "conflict" | "interrupted" | "stalled" | "rejected";
  failureClass?: FailureClass;
  gateFailures: Array<{ gate: string; detail: string }>;
  patchPath?: string;
  salvagedCheckpoint?: string;
}

export interface TaskState {
  id: string;
  status: TaskStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  workspacePath?: string;
  branch?: string;
  lastError?: string;
  feedback?: string;
  output?: AdapterResult;
  verification?: VerificationRecord[];
  changedFiles?: string[];
  patchPath?: string;
  approval?: TaskApproval;
  checkpoint?: TaskCheckpoint;
  adapterFinished?: boolean;
  previousAttempts?: PreviousAttempt[];
  acceptedCommit?: string;
  costUnitsUsed?: number;
  fingerprints?: AttemptFingerprint[];
}

export interface BudgetSnapshot {
  wallClockMsUsed: number;
  attemptsUsed: number;
  costUnitsUsed: number;
  limits: { maxWallClockMs?: number; maxAttemptsTotal?: number; maxCostUnits?: number };
  exhausted?: "wall_clock" | "attempts" | "cost";
  perTask?: Record<string, { attempts: number; costUnits: number }>;
}

export interface AttemptFingerprint {
  taskId: string;
  attempt: number;
  diffHash: string;
  failureHash: string;
}

export interface RunLease {
  runId: string;
  pid: number;
  hostname: string;
  owner: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export interface JournalEvent {
  seq: number;
  ts: string;
  runId: string;
  type: string;
  taskId?: string;
  attempt?: number;
  detail?: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface Diagnosis {
  taskId: string;
  attempt: number;
  failureClass: FailureClass;
  layer: EtclovgLayer;
  evidence: string[];
  retryable: boolean;
  recommendation: string;
}

export interface ConflictRecord {
  taskId: string;
  files: string[];
  detectedAt: string;
  integrationHead: string;
  taskCommit: string;
  resolutions: Array<{ attempt: number; by: "agent" | "human"; ok: boolean; detail?: string }>;
  status: "open" | "resolved" | "escalated";
  reason?: string;
}

export interface HandoffPacket {
  schema: "harness.handoff/v1";
  runId: string;
  taskId: string;
  attempt: number;
  from: { role: "coordinator" | "agent" | "verifier" | "human"; id: string };
  to: { role: "agent" | "human" | "coordinator"; id: string };
  intent: string;
  acceptanceCriteria: string[];
  constraints: {
    forbiddenPaths: string[];
    approvalRequiredFor: string[];
    budgetRemaining?: BudgetSnapshot;
  };
  dependencies: Array<{ taskId: string; status: TaskStatus; commit?: string; changedFiles: string[] }>;
  previousAttempts: PreviousAttempt[];
  completedWork: Array<{ taskId: string; summary: string; files: string[] }>;
  openDecisions: string[];
  evidence: Array<{ kind: "gate" | "patch" | "approval"; ref: string; ok?: boolean }>;
  authorizedBy?: { by: string; at: string; diffHash?: string };
  returnControlWhen: string[];
  createdAt: string;
  hash: string;
}

export interface RunState {
  schemaVersion?: number;
  runId: string;
  workflowName: string;
  manifestPath: string;
  repoPath: string;
  stateDir: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  concurrency: number;
  workspaceMode: WorkspaceMode;
  baseRef: string;
  integrationBranch?: string;
  integrationPath?: string;
  resultBranch?: string;
  resultCommit?: string;
  manifestHash?: string;
  policyHash?: string;
  journalSeq?: number;
  pauseReason?: PauseReason;
  pendingConflicts?: string[];
  budget?: BudgetSnapshot;
  leaseOwner?: string;
  tasks: Record<string, TaskState>;
  pendingApprovals: string[];
}

export interface AuditEvent {
  ts: string;
  runId: string;
  type: string;
  taskId?: string;
  detail?: Record<string, unknown>;
  seq?: number;
  attempt?: number;
  prevHash?: string;
  hash?: string;
}

export interface WorkspaceHandle {
  taskId: string;
  path: string;
  branch?: string;
}

export interface ChangeSet {
  files: string[];
  patch: string;
}

export type IntegrateResult =
  | { kind: "integrated"; commit: string }
  | { kind: "noop" }
  | { kind: "conflict"; files: string[]; conflictPatchPath: string; taskCommit: string; integrationHead: string };

export interface WorkspaceAdapter {
  readonly mode: WorkspaceMode;
  prepareRun(state: RunState): Promise<void>;
  restoreRun(state: RunState): Promise<void>;
  createTaskWorkspace(state: RunState, taskId: string): Promise<WorkspaceHandle>;
  salvageTaskWorkspace(
    state: RunState,
    taskId: string,
    checkpoint?: TaskCheckpoint,
    options?: { reset?: boolean },
  ): Promise<WorkspaceHandle | undefined>;
  checkpointTask(state: RunState, handle: WorkspaceHandle, label?: string): Promise<TaskCheckpoint | undefined>;
  collectChanges(handle: WorkspaceHandle, baseRef?: string): Promise<ChangeSet>;
  integrate(state: RunState, handle: WorkspaceHandle): Promise<IntegrateResult>;
  mergeIntegrationIntoTask(state: RunState, handle: WorkspaceHandle): Promise<IntegrateResult>;
  hasConflictMarkers(handle: WorkspaceHandle): Promise<boolean>;
  cleanupTask(state: RunState, handle: WorkspaceHandle): Promise<void>;
  cleanupRun(state: RunState, options?: { keepResultBranch?: boolean }): Promise<void>;
  resultCommit(state: RunState): Promise<string | undefined>;
}

export interface GovernanceDecision {
  action: PolicyAction;
  ruleId?: string;
  reason: string;
}

export interface PolicyLintFinding {
  severity: "error" | "warning";
  code: string;
  message: string;
  ruleId?: string;
}
