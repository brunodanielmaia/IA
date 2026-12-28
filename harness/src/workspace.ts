import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { HarnessError } from "./errors.js";
import { git, gitAllowFail } from "./exec.js";
import { runDir } from "./store.js";
import type { ChangeSet, RunState, WorkspaceAdapter, WorkspaceHandle, WorkspaceMode } from "./types.js";

export function createWorkspaceAdapter(mode: WorkspaceMode): WorkspaceAdapter {
  return mode === "directory" ? new DirectoryWorkspace() : new GitWorktreeWorkspace();
}

export class GitWorktreeWorkspace implements WorkspaceAdapter {
  readonly mode = "worktree" as const;

  async prepareRun(state: RunState): Promise<void> {
    await assertGitRepo(state.repoPath);
    await ensureGitIdentity(state.repoPath);
    const integrationBranch = `harness/${state.runId}/integration`;
    const integrationPath = path.join(runDir(state.stateDir, state.runId), "integration");
    await git(["branch", integrationBranch, state.baseRef], state.repoPath);
    await git(["worktree", "add", integrationPath, integrationBranch], state.repoPath);
    state.integrationBranch = integrationBranch;
    state.integrationPath = integrationPath;
  }

  async restoreRun(state: RunState): Promise<void> {
    await assertGitRepo(state.repoPath);
    await ensureGitIdentity(state.repoPath);
    if (!state.integrationPath || !state.integrationBranch) {
      throw new HarnessError("WORKSPACE", "Run is missing integration worktree metadata");
    }
    const exists = await pathExists(state.integrationPath);
    if (!exists) {
      await git(["worktree", "add", state.integrationPath, state.integrationBranch], state.repoPath);
    }
  }

  async createTaskWorkspace(state: RunState, taskId: string): Promise<WorkspaceHandle> {
    if (!state.integrationBranch) {
      throw new HarnessError("WORKSPACE", "Integration branch is not ready");
    }
    const branch = `harness/${state.runId}/${taskId}`;
    const workspacePath = path.join(runDir(state.stateDir, state.runId), "workspaces", taskId);
    await removeWorktreeIfPresent(state.repoPath, workspacePath);
    await deleteBranchIfPresent(state.repoPath, branch);
    await git(["worktree", "add", "-b", branch, workspacePath, state.integrationBranch], state.repoPath);
    return { taskId, path: workspacePath, branch };
  }

  async collectChanges(handle: WorkspaceHandle): Promise<ChangeSet> {
    await git(["add", "-A"], handle.path);
    const filesRaw = await git(["diff", "--cached", "--name-only"], handle.path);
    const patch = await git(["diff", "--cached"], handle.path);
    const files = filesRaw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return { files, patch };
  }

  async integrate(state: RunState, handle: WorkspaceHandle): Promise<void> {
    if (!state.integrationPath || !handle.branch) {
      throw new HarnessError("WORKSPACE", "Cannot integrate without worktree metadata");
    }
    const changes = await this.collectChanges(handle);
    if (changes.files.length === 0) {
      return;
    }
    const status = await git(["status", "--porcelain"], handle.path);
    if (status.trim() !== "") {
      await git(["commit", "-m", `harness: complete task ${handle.taskId}`], handle.path);
    }
    const merge = await gitAllowFail(["merge", "--no-ff", "--no-edit", handle.branch], state.integrationPath);
    if (merge.exitCode !== 0) {
      await gitAllowFail(["merge", "--abort"], state.integrationPath);
      throw new HarnessError(
        "WORKSPACE",
        `Failed to integrate task ${handle.taskId}: ${merge.stderr || merge.stdout}`.trim(),
      );
    }
  }

  async cleanupTask(state: RunState, handle: WorkspaceHandle): Promise<void> {
    await removeWorktreeIfPresent(state.repoPath, handle.path);
    if (handle.branch) {
      await deleteBranchIfPresent(state.repoPath, handle.branch);
    }
  }

  async cleanupRun(state: RunState): Promise<void> {
    for (const task of Object.values(state.tasks)) {
      if (task.workspacePath) {
        await removeWorktreeIfPresent(state.repoPath, task.workspacePath);
      }
      if (task.branch) {
        await deleteBranchIfPresent(state.repoPath, task.branch);
      }
    }
    if (state.integrationPath) {
      await removeWorktreeIfPresent(state.repoPath, state.integrationPath);
    }
    if (state.integrationBranch) {
      await deleteBranchIfPresent(state.repoPath, state.integrationBranch);
    }
    await gitAllowFail(["worktree", "prune"], state.repoPath);
  }
}

export class DirectoryWorkspace implements WorkspaceAdapter {
  readonly mode = "directory" as const;

  async prepareRun(state: RunState): Promise<void> {
    const integrationPath = path.join(runDir(state.stateDir, state.runId), "integration");
    await mkdir(integrationPath, { recursive: true });
    await copyDir(state.repoPath, integrationPath);
    state.integrationPath = integrationPath;
  }

  async restoreRun(state: RunState): Promise<void> {
    if (!state.integrationPath) {
      throw new HarnessError("WORKSPACE", "Run is missing integration directory");
    }
    await mkdir(state.integrationPath, { recursive: true });
  }

  async createTaskWorkspace(state: RunState, taskId: string): Promise<WorkspaceHandle> {
    if (!state.integrationPath) {
      throw new HarnessError("WORKSPACE", "Integration directory is not ready");
    }
    const workspacePath = path.join(runDir(state.stateDir, state.runId), "workspaces", taskId);
    await rm(workspacePath, { recursive: true, force: true });
    await mkdir(workspacePath, { recursive: true });
    await copyDir(state.integrationPath, workspacePath);
    return { taskId, path: workspacePath };
  }

  async collectChanges(handle: WorkspaceHandle): Promise<ChangeSet> {
    const files = await listFiles(handle.path);
    return { files, patch: files.map((file) => `file ${file}`).join("\n") };
  }

  async integrate(state: RunState, handle: WorkspaceHandle): Promise<void> {
    if (!state.integrationPath) {
      throw new HarnessError("WORKSPACE", "Integration directory is not ready");
    }
    await copyDir(handle.path, state.integrationPath);
  }

  async cleanupTask(_state: RunState, handle: WorkspaceHandle): Promise<void> {
    await rm(handle.path, { recursive: true, force: true });
  }

  async cleanupRun(state: RunState): Promise<void> {
    for (const task of Object.values(state.tasks)) {
      if (task.workspacePath) {
        await rm(task.workspacePath, { recursive: true, force: true });
      }
    }
  }
}

async function assertGitRepo(repoPath: string): Promise<void> {
  const result = await gitAllowFail(["rev-parse", "--is-inside-work-tree"], repoPath);
  if (result.exitCode !== 0 || result.stdout.trim() !== "true") {
    throw new HarnessError("WORKSPACE", `${repoPath} is not a Git repository`);
  }
}

async function ensureGitIdentity(repoPath: string): Promise<void> {
  const email = await gitAllowFail(["config", "user.email"], repoPath);
  const name = await gitAllowFail(["config", "user.name"], repoPath);
  if (email.exitCode !== 0 || email.stdout.trim() === "") {
    await git(["config", "user.email", "harness@localhost"], repoPath);
  }
  if (name.exitCode !== 0 || name.stdout.trim() === "") {
    await git(["config", "user.name", "Harness"], repoPath);
  }
  await git(["config", "commit.gpgsign", "false"], repoPath);
  await git(["config", "tag.gpgsign", "false"], repoPath);
}

async function removeWorktreeIfPresent(repoPath: string, workspacePath: string): Promise<void> {
  if (!(await pathExists(workspacePath))) {
    await gitAllowFail(["worktree", "prune"], repoPath);
    return;
  }
  const removed = await gitAllowFail(["worktree", "remove", "--force", workspacePath], repoPath);
  if (removed.exitCode !== 0) {
    await rm(workspacePath, { recursive: true, force: true });
    await gitAllowFail(["worktree", "prune"], repoPath);
  }
}

async function deleteBranchIfPresent(repoPath: string, branch: string): Promise<void> {
  await gitAllowFail(["branch", "-D", branch], repoPath);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  await cp(from, to, {
    recursive: true,
    filter: (source) => {
      const base = path.basename(source);
      return base !== ".git" && base !== ".harness" && base !== "node_modules" && base !== "dist";
    },
  });
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === ".harness") {
      continue;
    }
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(path.join(root, entry.name), relative)));
    } else {
      files.push(relative);
    }
  }
  return files.sort();
}
