import { readFile } from "node:fs/promises";
import path from "node:path";
import { hashCanonical } from "./hash.js";
import { writeTaskArtifact } from "./store.js";
import { nowIso } from "./time.js";
import type {
  HandoffPacket,
  RunState,
  TaskSpec,
  WorkflowManifest,
} from "./types.js";
import { buildLedger } from "./ledger.js";

export function acceptanceCriteria(task: TaskSpec): string[] {
  return (task.verify ?? []).map((gate) => {
    if (gate.type === "command") return `command: ${gate.command} exits 0`;
    if (gate.type === "files") return `files required: ${(gate.required ?? []).join(", ")}`;
    if (gate.type === "diff") return `diff policy maxFiles=${gate.maxFiles ?? "none"}`;
    return `reviewer: ${gate.command ?? gate.adapter?.type ?? "review"}`;
  });
}

export function buildHandoff(options: {
  state: RunState;
  manifest: WorkflowManifest;
  task: TaskSpec;
  attempt: number;
  openDecisions?: string[];
}): HandoffPacket {
  const { state, manifest, task, attempt } = options;
  const ledger = buildLedger(state, manifest);
  const forbiddenPaths = [
    ...(manifest.governance?.rules ?? []).filter((rule) => rule.action === "deny").flatMap((rule) => rule.paths ?? []),
    ...(task.verify ?? []).filter((gate) => gate.type === "diff").flatMap((gate) => gate.forbidden ?? []),
  ];
  const approvalRequiredFor = (manifest.governance?.rules ?? [])
    .filter((rule) => rule.action === "require_approval")
    .flatMap((rule) => [...(rule.operations ?? []), ...(rule.paths ?? []), ...(rule.tasks ?? [])]);

  const unsigned: Omit<HandoffPacket, "hash"> = {
    schema: "harness.handoff/v1",
    runId: state.runId,
    taskId: task.id,
    attempt,
    from: { role: "coordinator", id: "harness" },
    to: { role: "agent", id: task.adapter?.type ?? manifest.adapter?.type ?? "mock" },
    intent: task.prompt ?? task.name ?? task.id,
    acceptanceCriteria: acceptanceCriteria(task),
    constraints: {
      forbiddenPaths,
      approvalRequiredFor,
      budgetRemaining: state.budget,
    },
    dependencies: (task.dependsOn ?? []).map((dep) => ({
      taskId: dep,
      status: state.tasks[dep]?.status ?? "pending",
      commit: state.tasks[dep]?.acceptedCommit,
      changedFiles: state.tasks[dep]?.changedFiles ?? [],
    })),
    previousAttempts: state.tasks[task.id]?.previousAttempts ?? [],
    completedWork: ledger.tasks
      .filter((item) => item.status === "completed")
      .map((item) => ({ taskId: item.id, summary: `${item.id} completed`, files: item.files })),
    openDecisions: [...(options.openDecisions ?? []), ...(task.handoffNotes ?? [])],
    evidence: (state.tasks[task.id]?.verification ?? []).map((record, index) => ({
      kind: "gate" as const,
      ref: `${record.gate}:${index}`,
      ok: record.ok,
    })),
    authorizedBy: state.tasks[task.id]?.approval?.granted
      ? {
          by: state.tasks[task.id]?.approval?.by ?? "cli",
          at: state.tasks[task.id]?.approval?.at ?? nowIso(),
          diffHash: state.tasks[task.id]?.approval?.diffHash,
        }
      : undefined,
    returnControlWhen: [
      "gates fail after retry budget",
      "approval required",
      "budget exhausted",
      "conflict escalated",
    ],
    createdAt: nowIso(),
  };
  return { ...unsigned, hash: hashCanonical(unsigned) };
}

export function verifyHandoff(packet: HandoffPacket): boolean {
  const { hash, ...unsigned } = packet;
  return hashCanonical(unsigned) === hash;
}

export async function writeHandoff(
  state: RunState,
  packet: HandoffPacket,
): Promise<{ jsonPath: string; markdownPath: string }> {
  const jsonPath = await writeTaskArtifact(
    state,
    packet.taskId,
    `handoff-attempt-${packet.attempt}.json`,
    `${JSON.stringify(packet, null, 2)}\n`,
  );
  const markdownPath = await writeTaskArtifact(state, packet.taskId, `handoff-attempt-${packet.attempt}.md`, renderHandoff(packet));
  return { jsonPath, markdownPath };
}

export function renderHandoff(packet: HandoffPacket): string {
  const lines = [
    `# Handoff ${packet.taskId} attempt ${packet.attempt}`,
    "",
    `Intent: ${packet.intent}`,
    `Hash: ${packet.hash}`,
    "",
    "## Acceptance",
    ...packet.acceptanceCriteria.map((item) => `- ${item}`),
    "",
    "## Previous attempts",
  ];
  if (packet.previousAttempts.length === 0) {
    lines.push("- none");
  } else {
    for (const attempt of packet.previousAttempts) {
      lines.push(`- attempt ${attempt.attempt}: ${attempt.outcome} ${attempt.failureClass ?? ""}`.trim());
      for (const failure of attempt.gateFailures) {
        lines.push(`  - ${failure.gate}: ${failure.detail}`);
      }
      if (attempt.patchPath) lines.push(`  - patch: ${attempt.patchPath}`);
    }
  }
  lines.push("", "## Completed work");
  for (const item of packet.completedWork) {
    lines.push(`- ${item.taskId}: ${item.files.join(", ") || "-"}`);
  }
  if (packet.openDecisions.length > 0) {
    lines.push("", "## Open decisions");
    for (const item of packet.openDecisions) lines.push(`- ${item}`);
  }
  lines.push("");
  return lines.join("\n");
}

export async function readHandoff(filePath: string): Promise<HandoffPacket> {
  return JSON.parse(await readFile(filePath, "utf8")) as HandoffPacket;
}

export function latestHandoffPath(state: RunState, taskId: string, attempt: number): string {
  return path.join(state.stateDir, "runs", state.runId, "tasks", taskId, `handoff-attempt-${attempt}.json`);
}
