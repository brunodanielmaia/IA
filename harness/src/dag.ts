import { HarnessError } from "./errors.js";
import type { TaskSpec, TaskState } from "./types.js";

export function readyTasks(
  tasks: TaskSpec[],
  states: Record<string, TaskState>,
): TaskSpec[] {
  return tasks.filter((task) => {
    const state = states[task.id];
    if (!state || state.status !== "pending") {
      return false;
    }
    return (task.dependsOn ?? []).every((dep) => states[dep]?.status === "completed");
  });
}

export function blockedByFailure(
  tasks: TaskSpec[],
  states: Record<string, TaskState>,
): string[] {
  const failed = new Set(
    Object.values(states)
      .filter((state) => state.status === "failed" || state.status === "denied" || state.status === "stalled" || state.status === "rejected" || state.status === "skipped")
      .map((state) => state.id),
  );
  if (failed.size === 0) {
    return [];
  }
  const blocked: string[] = [];
  const dependsOnFailed = (id: string, seen: Set<string>): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const task = tasks.find((item) => item.id === id);
    for (const dep of task?.dependsOn ?? []) {
      if (failed.has(dep) || dependsOnFailed(dep, seen)) {
        return true;
      }
    }
    return false;
  };
  for (const task of tasks) {
    const state = states[task.id];
    if (state?.status === "pending" && dependsOnFailed(task.id, new Set())) {
      blocked.push(task.id);
    }
  }
  return blocked;
}

export function assertAcyclic(tasks: TaskSpec[]): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(tasks.map((task) => [task.id, task]));

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new HarnessError("DAG", `Cycle detected at ${id}`);
    }
    visiting.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };

  for (const task of tasks) {
    visit(task.id);
  }
}

export function topologicalOrder(tasks: TaskSpec[]): string[] {
  assertAcyclic(tasks);
  const remaining = new Map(tasks.map((task) => [task.id, new Set(task.dependsOn ?? [])]));
  const order: string[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => deps.size === 0)
      .map(([id]) => id)
      .sort();
    if (ready.length === 0) {
      throw new HarnessError("DAG", "Cycle detected while ordering tasks");
    }
    for (const id of ready) {
      remaining.delete(id);
      order.push(id);
      for (const deps of remaining.values()) {
        deps.delete(id);
      }
    }
  }
  return order;
}
