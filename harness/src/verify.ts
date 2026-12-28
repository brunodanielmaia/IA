import { access } from "node:fs/promises";
import path from "node:path";
import { createAdapter } from "./adapters/index.js";
import { runShell } from "./exec.js";
import { matchesAny } from "./glob.js";
import type { ChangeSet, TaskSpec, VerificationRecord, VerifyGate } from "./types.js";

export async function runVerification(options: {
  runId: string;
  task: TaskSpec;
  attempt: number;
  workspacePath: string;
  timeoutMs: number;
  changes: ChangeSet;
  feedback: string;
}): Promise<{ ok: boolean; records: VerificationRecord[]; feedback: string; flaky: boolean; environmentError: boolean }> {
  const gates = options.task.verify ?? [];
  const records: VerificationRecord[] = [];
  const failures: string[] = [];
  let flaky = false;
  let environmentError = false;

  for (const gate of gates) {
    const started = Date.now();
    let record = await runGate(gate, options);
    const reruns = gate.flakeReruns ?? 0;
    const policy = gate.flakePolicy ?? "rerun_gate_only";
    if (!record.ok && reruns > 0 && (gate.type === "command" || gate.type === "reviewer")) {
      let passed = false;
      for (let i = 0; i < reruns; i += 1) {
        const again = await runGate(gate, options);
        if (again.ok) {
          passed = true;
          record = {
            ...again,
            flaky: true,
            flakeReruns: i + 1,
            ok: policy === "pass_if_any" || policy === "rerun_gate_only",
            detail: `flaky gate passed on rerun ${i + 1}`,
          };
          flaky = true;
          break;
        }
      }
      if (!passed) {
        record = { ...record, flaky: true, flakeReruns: reruns };
        flaky = true;
      }
    }
    record.durationMs = Date.now() - started;
    records.push(record);
    if (record.exitCode === 127 || /not found|ENOENT/i.test(record.detail)) {
      environmentError = true;
    }
    if (!record.ok) {
      failures.push(`${gate.type}: ${record.detail}`);
    }
  }

  return {
    ok: failures.length === 0,
    records,
    feedback: failures.join("\n"),
    flaky,
    environmentError,
  };
}

async function runGate(
  gate: VerifyGate,
  options: {
    runId: string;
    task: TaskSpec;
    attempt: number;
    workspacePath: string;
    timeoutMs: number;
    changes: ChangeSet;
    feedback: string;
  },
): Promise<VerificationRecord> {
  const timeoutMs = gate.timeoutMs ?? options.timeoutMs;
  if (gate.type === "command") {
    const result = await runShell(gate.command ?? "false", {
      cwd: options.workspacePath,
      timeoutMs,
      env: {
        HARNESS_RUN_ID: options.runId,
        HARNESS_TASK_ID: options.task.id,
        HARNESS_ATTEMPT: String(options.attempt),
        HARNESS_WORKSPACE: options.workspacePath,
        HARNESS_FEEDBACK: options.feedback,
      },
    });
    return {
      gate: "command",
      ok: result.exitCode === 0,
      detail: result.exitCode === 0 ? "command passed" : (result.stderr || result.stdout || `exit ${result.exitCode}`).trim(),
      durationMs: 0,
      exitCode: result.exitCode,
    };
  }

  if (gate.type === "files") {
    const missing: string[] = [];
    for (const required of gate.required ?? []) {
      try {
        await access(path.join(options.workspacePath, required));
      } catch {
        missing.push(required);
      }
    }
    const presentForbidden: string[] = [];
    for (const forbidden of gate.forbidden ?? []) {
      try {
        await access(path.join(options.workspacePath, forbidden));
        presentForbidden.push(forbidden);
      } catch {
        // absent is expected
      }
    }
    const ok = missing.length === 0 && presentForbidden.length === 0;
    const detail = ok
      ? "file policy passed"
      : [
          missing.length ? `missing: ${missing.join(", ")}` : "",
          presentForbidden.length ? `forbidden present: ${presentForbidden.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("; ");
    return { gate: "files", ok, detail, durationMs: 0 };
  }

  if (gate.type === "diff") {
    const forbiddenHits = (gate.forbidden ?? []).length
      ? options.changes.files.filter((file) => matchesAny(gate.forbidden, file))
      : [];
    const tooMany = gate.maxFiles !== undefined && options.changes.files.length > gate.maxFiles;
    const ok = forbiddenHits.length === 0 && !tooMany;
    const detail = ok
      ? `diff accepted (${options.changes.files.length} files)`
      : [
          forbiddenHits.length ? `forbidden paths: ${forbiddenHits.join(", ")}` : "",
          tooMany ? `changed ${options.changes.files.length} files, max ${gate.maxFiles}` : "",
        ]
          .filter(Boolean)
          .join("; ");
    return { gate: "diff", ok, detail, durationMs: 0 };
  }

  if (gate.command) {
    const result = await runShell(gate.command, { cwd: options.workspacePath, timeoutMs });
    return {
      gate: "reviewer",
      ok: result.exitCode === 0,
      detail: result.exitCode === 0 ? "reviewer passed" : (result.stderr || result.stdout || "reviewer failed").trim(),
      durationMs: 0,
      exitCode: result.exitCode,
    };
  }

  const adapterSpec = gate.adapter ?? { type: "mock" as const, actions: [] };
  const adapter = createAdapter(adapterSpec);
  const result = await adapter.run({
    runId: options.runId,
    taskId: `${options.task.id}:reviewer`,
    attempt: options.attempt,
    workspacePath: options.workspacePath,
    prompt: options.task.prompt ?? options.task.name ?? options.task.id,
    feedback: options.feedback,
    timeoutMs,
    spec: adapterSpec,
  });
  return {
    gate: "reviewer",
    ok: result.ok,
    detail: result.ok ? "reviewer passed" : (result.stderr || result.stdout || "reviewer failed").trim(),
    durationMs: 0,
    exitCode: result.exitCode,
  };
}
