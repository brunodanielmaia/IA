import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { sha256 } from "./hash.js";
import { git, gitAllowFail } from "./exec.js";
import { runDir } from "./store.js";
import { nowIso } from "./time.js";
import type { RunState, TaskSpec, TaskState, WorkflowManifest } from "./types.js";

export async function worktreeDiffHash(workspacePath: string, baseRef?: string): Promise<{ diffHash: string; treeHash: string; patch: string }> {
  await gitAllowFail(["add", "-A"], workspacePath);
  const patch = baseRef
    ? (await gitAllowFail(["diff", baseRef], workspacePath)).stdout
    : (await gitAllowFail(["diff", "--cached"], workspacePath)).stdout;
  const tree = await gitAllowFail(["write-tree"], workspacePath);
  return {
    diffHash: sha256(patch),
    treeHash: tree.stdout.trim(),
    patch,
  };
}

export async function writeApprovalPacket(options: {
  state: RunState;
  task: TaskSpec;
  taskState: TaskState;
  reason: string;
  ruleId?: string;
}): Promise<{ jsonPath: string; markdownPath: string; diffHash: string }> {
  const workspace = options.taskState.workspacePath;
  const hashes = workspace
    ? await worktreeDiffHash(workspace, options.state.integrationBranch)
    : { diffHash: sha256(options.taskState.patchPath ?? ""), treeHash: "", patch: "" };
  const packet = {
    taskId: options.task.id,
    intent: options.task.prompt ?? options.task.name ?? options.task.id,
    ruleId: options.ruleId,
    reason: options.reason,
    changedFiles: options.taskState.changedFiles ?? [],
    patch: hashes.patch,
    gates: options.taskState.verification ?? [],
    budget: options.state.budget,
    diffHash: hashes.diffHash,
    treeHash: hashes.treeHash,
    createdAt: nowIso(),
  };
  const dir = path.join(runDir(options.state.stateDir, options.state.runId), "approvals");
  const jsonPath = path.join(dir, `${options.task.id}.packet.json`);
  const markdownPath = path.join(dir, `${options.task.id}.packet.md`);
  await atomicWrite(jsonPath, `${JSON.stringify(packet, null, 2)}\n`);
  await atomicWrite(
    markdownPath,
    [
      `# Approval packet ${options.task.id}`,
      "",
      `Intent: ${packet.intent}`,
      `Rule: ${packet.ruleId ?? "none"}`,
      `Reason: ${packet.reason}`,
      `Diff hash: ${packet.diffHash}`,
      `Files: ${packet.changedFiles.join(", ") || "-"}`,
      "",
      "```diff",
      packet.patch.trimEnd() || "(empty)",
      "```",
      "",
    ].join("\n"),
  );
  return { jsonPath, markdownPath, diffHash: hashes.diffHash };
}

export function approvalExpired(task: TaskState, manifest: WorkflowManifest, now = Date.now()): boolean {
  const ttl = manifest.governance?.approval?.ttlMs;
  if (!ttl || !task.approval?.granted || !task.approval.at) return false;
  const expires = task.approval.expiresAt ? Date.parse(task.approval.expiresAt) : Date.parse(task.approval.at) + ttl;
  return now > expires;
}

export function bindApprovals(manifest: WorkflowManifest): boolean {
  return manifest.governance?.approval?.bindToDiff !== false;
}

export async function currentTreeHash(workspacePath: string): Promise<string> {
  const result = await git(["rev-parse", "HEAD^{tree}"], workspacePath);
  return result.trim();
}
