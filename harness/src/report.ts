import { readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { readAuditHead, verifyChain } from "./audit-chain.js";
import { readDiagnosis } from "./diagnose.js";
import { elapsedMs } from "./time.js";
import { auditHeadPath, auditPath, readAudit, runDir } from "./store.js";
import { readJournal } from "./audit-chain.js";
import type { RunState } from "./types.js";

export interface RunReport {
  runId: string;
  workflowName: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  durationMs: number;
  resultBranch?: string;
  resultCommit?: string;
  tasks: Array<{
    id: string;
    status: string;
    attempts: number;
    durationMs: number | null;
    changedFiles: string[];
    lastError?: string;
    approval?: RunState["tasks"][string]["approval"];
  }>;
  pendingApprovals: string[];
}

export async function buildReport(state: RunState): Promise<RunReport> {
  return {
    runId: state.runId,
    workflowName: state.workflowName,
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    durationMs: elapsedMs(state.createdAt, state.updatedAt),
    resultBranch: state.resultBranch,
    resultCommit: state.resultCommit,
    tasks: Object.values(state.tasks).map((task) => ({
      id: task.id,
      status: task.status,
      attempts: task.attempts,
      durationMs: task.startedAt && task.finishedAt ? elapsedMs(task.startedAt, task.finishedAt) : null,
      changedFiles: task.changedFiles ?? [],
      lastError: task.lastError,
      approval: task.approval,
    })),
    pendingApprovals: state.pendingApprovals,
  };
}

export async function writeReport(state: RunState): Promise<{ jsonPath: string; markdownPath: string; report: RunReport }> {
  const report = await buildReport(state);
  const dir = runDir(state.stateDir, state.runId);
  const jsonPath = path.join(dir, "report.json");
  const markdownPath = path.join(dir, "report.md");
  await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await atomicWrite(markdownPath, await renderMarkdown(state, report));
  return { jsonPath, markdownPath, report };
}

async function renderMarkdown(state: RunState, report: RunReport): Promise<string> {
  const lines: string[] = [
    `# Run ${report.runId}`,
    "",
    `- Workflow: ${report.workflowName}`,
    `- Status: ${report.status}`,
    `- Duration: ${report.durationMs}ms`,
    `- Repo: ${state.repoPath}`,
    "",
    "## Result",
    "",
    `- Branch: ${state.resultBranch ?? "none"}`,
    `- Commit: ${state.resultCommit ?? "none"}`,
  ];
  if (state.resultBranch) {
    lines.push(`- Inspect: \`git log ${state.resultBranch}\``);
    lines.push(`- Diff: \`git diff ${state.baseRef}..${state.resultBranch}\``);
  }
  lines.push("", "## Tasks", "", "| Task | Status | Attempts | Files |", "|---|---|---|---|");
  for (const task of report.tasks) {
    lines.push(`| ${task.id} | ${task.status} | ${task.attempts} | ${task.changedFiles.join(", ") || "-"} |`);
  }
  if (report.pendingApprovals.length > 0) {
    lines.push("", "## Pending approvals", "");
    for (const taskId of report.pendingApprovals) lines.push(`- ${taskId}`);
  }
  if (state.budget) {
    lines.push("", "## Budget", "");
    lines.push(`- Attempts: ${state.budget.attemptsUsed}`);
    lines.push(`- Cost units: ${state.budget.costUnitsUsed}`);
    lines.push(`- Wall clock: ${state.budget.wallClockMsUsed}ms`);
  }
  const diagnoses = await readDiagnosis(state);
  if (diagnoses.length > 0) {
    lines.push("", "## Diagnosis", "");
    for (const item of diagnoses) {
      lines.push(`- ${item.taskId} attempt ${item.attempt}: ${item.failureClass} [${item.layer}] ${item.recommendation}`);
    }
  }
  const chain = verifyChain(await readJournal(auditPath(state.stateDir, state.runId)));
  const head = await readAuditHead(auditHeadPath(state.stateDir, state.runId));
  lines.push("", "## Audit", "");
  lines.push(`- Chain: ${chain.ok ? "intact" : "broken"}`);
  lines.push(`- Head: ${head?.head ?? chain.head ?? "none"}`);
  lines.push("", "## Diffs", "");
  for (const task of Object.values(state.tasks)) {
    lines.push(`### ${task.id}`, "");
    if (!task.patchPath) {
      lines.push("_No patch recorded._", "");
      continue;
    }
    try {
      const patch = await readFile(task.patchPath, "utf8");
      lines.push("```diff", patch.trimEnd() || "(empty)", "```", "");
    } catch {
      lines.push("_Patch file missing._", "");
    }
  }
  const audit = await readAudit(state.stateDir, state.runId);
  lines.push("## Events", "");
  for (const event of audit) {
    lines.push(`- ${event.ts} ${event.type}${event.taskId ? ` [${event.taskId}]` : ""}`);
  }
  lines.push("");
  return lines.join("\n");
}
