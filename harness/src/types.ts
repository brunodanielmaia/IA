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
  | "denied";

export type RunStatus = "running" | "paused" | "completed" | "failed" | "denied";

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
}

export interface GovernanceRule {
  id: string;
  action: PolicyAction;
  paths?: string[];
  operations?: string[];
  tasks?: string[];
}

export interface TaskSpec {
  id: string;
  name?: string;
  dependsOn?: string[];
  timeoutMs?: number;
  retries?: number;
  adapter?: AdapterSpec;
  verify?: VerifyGate[];
  operations?: string[];
  prompt?: string;
}

export interface WorkflowManifest {
  name: string;
  version?: number;
  concurrency?: number;
  workspace?: {
    mode?: WorkspaceMode;
    repo?: string;
    baseRef?: string;
  };
  adapter?: AdapterSpec;
  defaults?: {
    timeoutMs?: number;
    retries?: number;
  };
  governance?: {
    default?: PolicyAction;
    rules?: GovernanceRule[];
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
}

export interface TaskApproval {
  required: boolean;
  granted: boolean;
  ruleId?: string;
  by?: string;
  note?: string;
  at?: string;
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
}

export interface RunState {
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
  tasks: Record<string, TaskState>;
  pendingApprovals: string[];
}

export interface AuditEvent {
  ts: string;
  runId: string;
  type: string;
  taskId?: string;
  detail?: Record<string, unknown>;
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

export interface WorkspaceAdapter {
  readonly mode: WorkspaceMode;
  prepareRun(state: RunState): Promise<void>;
  restoreRun(state: RunState): Promise<void>;
  createTaskWorkspace(state: RunState, taskId: string): Promise<WorkspaceHandle>;
  collectChanges(handle: WorkspaceHandle): Promise<ChangeSet>;
  integrate(state: RunState, handle: WorkspaceHandle): Promise<void>;
  cleanupTask(state: RunState, handle: WorkspaceHandle): Promise<void>;
  cleanupRun(state: RunState): Promise<void>;
}

export interface GovernanceDecision {
  action: PolicyAction;
  ruleId?: string;
  reason: string;
}
