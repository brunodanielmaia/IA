import { sha256 } from "./hash.js";
import type { AttemptFingerprint, StallSpec, TaskState } from "./types.js";

export function normalizeFailure(text: string): string {
  return text
    .replaceAll(/\/tmp\/[^\s]+/g, "<tmp>")
    .replaceAll(/\d{4}-\d{2}-\d{2}T[0-9:.]+Z/g, "<ts>")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function fingerprintAttempt(taskId: string, attempt: number, patch: string, failure: string): AttemptFingerprint {
  return {
    taskId,
    attempt,
    diffHash: sha256(patch.trim()),
    failureHash: sha256(normalizeFailure(failure)),
  };
}

export function detectStall(task: TaskState, spec?: StallSpec): { stalled: boolean; reason?: string } {
  if (!spec) return { stalled: false };
  const prints = task.fingerprints ?? [];
  const diffNeed = spec.sameDiffRepeats ?? 0;
  const failNeed = spec.sameFailureRepeats ?? 0;
  if (diffNeed > 1 && prints.length >= diffNeed) {
    const tail = prints.slice(-diffNeed);
    if (tail.every((item) => item.diffHash === tail[0]?.diffHash)) {
      return { stalled: true, reason: `same diff repeated ${diffNeed} times` };
    }
  }
  if (failNeed > 1 && prints.length >= failNeed) {
    const tail = prints.slice(-failNeed);
    if (tail.every((item) => item.failureHash === tail[0]?.failureHash)) {
      return { stalled: true, reason: `same failure repeated ${failNeed} times` };
    }
  }
  return { stalled: false };
}
