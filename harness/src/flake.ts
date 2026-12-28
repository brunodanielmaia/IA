import type { VerificationRecord } from "./types.js";

export function isCommandMissing(detail: string, exitCode?: number): boolean {
  return exitCode === 127 || /not found|ENOENT/i.test(detail);
}

export function markFlaky(record: VerificationRecord, reruns: number): VerificationRecord {
  return { ...record, flaky: true, flakeReruns: reruns, ok: record.ok };
}
