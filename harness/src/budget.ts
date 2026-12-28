import path from "node:path";
import { atomicWrite } from "./atomic.js";
import { runDir } from "./store.js";
import type { BudgetSnapshot, BudgetSpec, RunState, TaskSpec, WorkflowManifest } from "./types.js";

export function emptyBudget(manifest: WorkflowManifest): BudgetSnapshot {
  return {
    wallClockMsUsed: 0,
    attemptsUsed: 0,
    costUnitsUsed: 0,
    limits: {
      maxWallClockMs: manifest.budget?.maxWallClockMs,
      maxAttemptsTotal: manifest.budget?.maxAttemptsTotal,
      maxCostUnits: manifest.budget?.maxCostUnits,
    },
    perTask: {},
  };
}

export function checkBudget(snapshot: BudgetSnapshot, spec?: BudgetSpec): BudgetSnapshot["exhausted"] | undefined {
  const maxWallClockMs = snapshot.limits.maxWallClockMs ?? spec?.maxWallClockMs;
  const maxAttemptsTotal = snapshot.limits.maxAttemptsTotal ?? spec?.maxAttemptsTotal;
  const maxCostUnits = snapshot.limits.maxCostUnits ?? spec?.maxCostUnits;
  if (maxWallClockMs !== undefined && snapshot.wallClockMsUsed >= maxWallClockMs) {
    return "wall_clock";
  }
  if (maxAttemptsTotal !== undefined && snapshot.attemptsUsed >= maxAttemptsTotal) {
    return "attempts";
  }
  if (maxCostUnits !== undefined && snapshot.costUnitsUsed >= maxCostUnits) {
    return "cost";
  }
  return undefined;
}

export function recordAttempt(snapshot: BudgetSnapshot, task: TaskSpec, costUnits: number): void {
  snapshot.attemptsUsed += 1;
  snapshot.costUnitsUsed += costUnits;
  snapshot.perTask ??= {};
  const current = snapshot.perTask[task.id] ?? { attempts: 0, costUnits: 0 };
  current.attempts += 1;
  current.costUnits += costUnits;
  snapshot.perTask[task.id] = current;
}

export function addWallClock(snapshot: BudgetSnapshot, startedAt: number): void {
  snapshot.wallClockMsUsed += Math.max(0, Date.now() - startedAt);
}

export async function writeBudget(state: RunState): Promise<void> {
  if (!state.budget) return;
  await atomicWrite(path.join(runDir(state.stateDir, state.runId), "budget.json"), `${JSON.stringify(state.budget, null, 2)}\n`);
}

export function extendBudget(
  snapshot: BudgetSnapshot,
  extra: { attempts?: number; cost?: number; wallClockMs?: number },
): void {
  if (extra.attempts !== undefined) {
    snapshot.limits.maxAttemptsTotal = (snapshot.limits.maxAttemptsTotal ?? snapshot.attemptsUsed) + extra.attempts;
  }
  if (extra.cost !== undefined) {
    snapshot.limits.maxCostUnits = (snapshot.limits.maxCostUnits ?? snapshot.costUnitsUsed) + extra.cost;
  }
  if (extra.wallClockMs !== undefined) {
    snapshot.limits.maxWallClockMs = (snapshot.limits.maxWallClockMs ?? snapshot.wallClockMsUsed) + extra.wallClockMs;
  }
  snapshot.exhausted = undefined;
}
