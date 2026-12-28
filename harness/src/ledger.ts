import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { runDir } from "./store.js";
import type { RunState, WorkflowManifest } from "./types.js";

export interface Ledger {
  goal: string;
  workflowName: string;
  runId: string;
  tasks: Array<{
    id: string;
    status: string;
    commit?: string;
    files: string[];
  }>;
  decisions: Array<{ taskId: string; decision: string; by?: string; reason?: string; at?: string; diffHash?: string }>;
  openItems: string[];
}

export function ledgerPaths(state: RunState): { json: string; markdown: string } {
  const dir = runDir(state.stateDir, state.runId);
  return { json: path.join(dir, "ledger.json"), markdown: path.join(dir, "ledger.md") };
}

export function buildLedger(state: RunState, manifest: WorkflowManifest): Ledger {
  const decisions: Ledger["decisions"] = [];
  for (const task of Object.values(state.tasks)) {
    if (task.approval?.decision === "approved" || task.approval?.granted) {
      decisions.push({
        taskId: task.id,
        decision: "approved",
        by: task.approval.by,
        reason: task.approval.note,
        at: task.approval.at,
        diffHash: task.approval.diffHash,
      });
    }
    if (task.approval?.decision === "rejected" || task.status === "rejected") {
      decisions.push({
        taskId: task.id,
        decision: "rejected",
        by: task.approval?.by,
        reason: task.approval?.rejectedReason,
        at: task.approval?.at,
      });
    }
  }
  const openItems = [
    ...state.pendingApprovals.map((id) => `approval pending: ${id}`),
    ...(state.pendingConflicts ?? []).map((id) => `conflict pending: ${id}`),
  ];
  return {
    goal: manifest.goal ?? manifest.name,
    workflowName: manifest.name,
    runId: state.runId,
    tasks: Object.values(state.tasks).map((task) => ({
      id: task.id,
      status: task.status,
      commit: task.acceptedCommit,
      files: task.changedFiles ?? [],
    })),
    decisions,
    openItems,
  };
}

export async function writeLedger(state: RunState, manifest: WorkflowManifest): Promise<Ledger> {
  const ledger = buildLedger(state, manifest);
  const paths = ledgerPaths(state);
  await atomicWrite(paths.json, `${JSON.stringify(ledger, null, 2)}\n`);
  await atomicWrite(paths.markdown, renderLedger(ledger));
  return ledger;
}

export function renderLedger(ledger: Ledger): string {
  const lines = [
    `# Ledger ${ledger.runId}`,
    "",
    `Goal: ${ledger.goal}`,
    "",
    "## Tasks",
    "",
  ];
  for (const task of ledger.tasks) {
    lines.push(`- ${task.id}: ${task.status}${task.commit ? ` @ ${task.commit}` : ""} [${task.files.join(", ") || "-"}]`);
  }
  lines.push("", "## Decisions", "");
  if (ledger.decisions.length === 0) {
    lines.push("- none");
  } else {
    for (const decision of ledger.decisions) {
      lines.push(`- ${decision.taskId}: ${decision.decision} by ${decision.by ?? "unknown"} ${decision.reason ?? ""}`.trim());
    }
  }
  lines.push("", "## Open items", "");
  if (ledger.openItems.length === 0) {
    lines.push("- none");
  } else {
    for (const item of ledger.openItems) {
      lines.push(`- ${item}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
