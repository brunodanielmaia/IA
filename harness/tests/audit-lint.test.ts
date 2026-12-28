import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { verifyChain, readJournal } from "../src/audit-chain.js";
import { startRun } from "../src/coordinator.js";
import { hashCanonical } from "../src/hash.js";
import { lintPolicy } from "../src/policy-lint.js";
import { auditPath } from "../src/store.js";
import { createTempRepo, stateDirFor, writeManifest } from "./helpers.js";

test("audit verify detects tampering and missing events", async () => {
  const repo = await createTempRepo();
  const manifest = await writeManifest(repo, {
    name: "audit",
    tasks: [{ id: "one", adapter: { type: "mock", actions: [{ write: "a.txt", content: "a\n" }] } }],
  });
  const state = await startRun({ manifestPath: manifest, repoPath: repo, stateDir: stateDirFor(repo) });
  const file = auditPath(stateDirFor(repo), state.runId);
  const events = await readJournal(file);
  assert.equal(verifyChain(events).ok, true);
  const tampered = events.map((event) => ({ ...event }));
  if (tampered[1]) tampered[1] = { ...tampered[1], detail: { tampered: true } };
  assert.equal(verifyChain(tampered).ok, false);
  assert.equal(verifyChain(events.slice(0, -1).concat(events.slice(-1).map((event) => ({ ...event, seq: event.seq + 1 })))).ok, false);
  await writeFile(file, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
  const raw = await readFile(file, "utf8");
  assert.match(raw, /"hash":/);
});

test("canonical key order does not change the hash", () => {
  assert.equal(hashCanonical({ b: 1, a: 2 }), hashCanonical({ a: 2, b: 1 }));
});

test("policy lint reports duplicate ids, contradictions, and unknown tasks", () => {
  const duplicate = lintPolicy({
    name: "lint",
    tasks: [{ id: "a" }],
    governance: {
      rules: [
        { id: "same", action: "allow", tasks: ["a"] },
        { id: "same", action: "deny", tasks: ["a"] },
      ],
    },
  });
  assert.ok(duplicate.some((item) => item.code === "duplicate_rule_id" && item.severity === "error"));
  assert.ok(duplicate.some((item) => item.code === "contradictory_rules" && item.severity === "warning"));

  const unknown = lintPolicy({
    name: "lint",
    tasks: [{ id: "a" }],
    governance: { rules: [{ id: "ghost", action: "deny", tasks: ["missing"] }] },
  });
  assert.ok(unknown.some((item) => item.code === "unknown_task"));
});
