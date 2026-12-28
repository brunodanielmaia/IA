import assert from "node:assert/strict";
import test from "node:test";
import { readyTasks, topologicalOrder } from "../src/dag.js";
import { validateManifest } from "../src/manifest.js";
import type { TaskState } from "../src/types.js";

test("topological order respects dependencies", () => {
  const order = topologicalOrder([
    { id: "c", dependsOn: ["a", "b"] },
    { id: "a" },
    { id: "b", dependsOn: ["a"] },
  ]);
  assert.deepEqual(order, ["a", "b", "c"]);
});

test("ready tasks unlock only after dependencies complete", () => {
  const tasks = [
    { id: "a" },
    { id: "b" },
    { id: "c", dependsOn: ["a", "b"] },
  ];
  const states: Record<string, TaskState> = {
    a: { id: "a", status: "completed", attempts: 1 },
    b: { id: "b", status: "pending", attempts: 0 },
    c: { id: "c", status: "pending", attempts: 0 },
  };
  assert.deepEqual(
    readyTasks(tasks, states).map((task) => task.id),
    ["b"],
  );
  states.b = { id: "b", status: "completed", attempts: 1 };
  assert.deepEqual(
    readyTasks(tasks, states).map((task) => task.id),
    ["c"],
  );
});

test("manifest validation rejects cycles", () => {
  assert.throws(
    () =>
      validateManifest({
        name: "cycle",
        tasks: [
          { id: "a", dependsOn: ["b"] },
          { id: "b", dependsOn: ["a"] },
        ],
      }),
    /Cycle detected/,
  );
});
