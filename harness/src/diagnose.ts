import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { runDir } from "./store.js";
import type { Diagnosis, EtclovgLayer, FailureClass, RunState } from "./types.js";

const LAYER: Record<FailureClass, EtclovgLayer> = {
  agent_error: "T",
  agent_timeout: "E",
  verification_failed: "V",
  flaky_gate: "V",
  environment_error: "E",
  integration_conflict: "L",
  post_merge_regression: "V",
  policy_denied: "G",
  approval_rejected: "G",
  budget_exhausted: "O",
  stalled: "O",
  interrupted: "L",
  blocked_by_dependency: "L",
};

const RETRYABLE: Record<FailureClass, boolean> = {
  agent_error: true,
  agent_timeout: true,
  verification_failed: true,
  flaky_gate: true,
  environment_error: false,
  integration_conflict: true,
  post_merge_regression: true,
  policy_denied: false,
  approval_rejected: false,
  budget_exhausted: false,
  stalled: false,
  interrupted: true,
  blocked_by_dependency: false,
};

export function classifyFailure(input: {
  exitCode?: number;
  timedOut?: boolean;
  stderr?: string;
  kind?: FailureClass;
}): FailureClass {
  if (input.kind) return input.kind;
  if (input.timedOut || input.exitCode === 124) return "agent_timeout";
  if (input.exitCode === 127 || /ENOENT|not found|No such file/i.test(input.stderr ?? "")) {
    return "environment_error";
  }
  if (input.exitCode !== undefined && input.exitCode !== 0) return "agent_error";
  return "verification_failed";
}

export function makeDiagnosis(taskId: string, attempt: number, failureClass: FailureClass, evidence: string[]): Diagnosis {
  return {
    taskId,
    attempt,
    failureClass,
    layer: LAYER[failureClass],
    evidence,
    retryable: RETRYABLE[failureClass],
    recommendation: recommendationFor(failureClass),
  };
}

function recommendationFor(failureClass: FailureClass): string {
  switch (failureClass) {
    case "environment_error":
      return "Fix the environment or missing tool before blaming the agent.";
    case "flaky_gate":
      return "Stabilize the gate; do not spend another agent attempt yet.";
    case "integration_conflict":
      return "Resolve the conflict in the kept worktree, then re-run gates.";
    case "policy_denied":
      return "Change the patch or the policy; the change was refused.";
    case "budget_exhausted":
      return "Extend the budget or reduce remaining work.";
    case "stalled":
      return "The same failure repeated; change the approach instead of retrying.";
    default:
      return "Inspect the evidence and retry only if the cause can change.";
  }
}

export async function writeDiagnosis(state: RunState, diagnoses: Diagnosis[]): Promise<void> {
  await atomicWrite(
    path.join(runDir(state.stateDir, state.runId), "diagnosis.json"),
    `${JSON.stringify(diagnoses, null, 2)}\n`,
  );
}

export async function readDiagnosis(state: RunState): Promise<Diagnosis[]> {
  try {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(path.join(runDir(state.stateDir, state.runId), "diagnosis.json"), "utf8")) as Diagnosis[];
  } catch {
    return [];
  }
}
