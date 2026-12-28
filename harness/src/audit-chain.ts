import { appendFile, readFile, writeFile } from "node:fs/promises";
import { atomicWrite } from "./atomic.js";
import { GENESIS_HASH, hashCanonical } from "./hash.js";
import { nowIso } from "./time.js";
import type { JournalEvent } from "./types.js";

export function eventHash(event: Omit<JournalEvent, "hash">): string {
  return hashCanonical(event);
}

export function sealEvent(
  partial: Omit<JournalEvent, "hash" | "prevHash" | "seq" | "ts"> & { ts?: string },
  seq: number,
  prevHash: string,
): JournalEvent {
  const unsigned: Omit<JournalEvent, "hash"> = {
    seq,
    ts: partial.ts ?? nowIso(),
    runId: partial.runId,
    type: partial.type,
    prevHash,
  };
  if (partial.taskId !== undefined) unsigned.taskId = partial.taskId;
  if (partial.attempt !== undefined) unsigned.attempt = partial.attempt;
  if (partial.detail !== undefined) unsigned.detail = partial.detail;
  return { ...unsigned, hash: eventHash(unsigned) };
}

export async function readJournal(filePath: string): Promise<JournalEvent[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as JournalEvent);
  } catch {
    return [];
  }
}

export async function appendJournalEvent(
  filePath: string,
  event: Omit<JournalEvent, "hash" | "prevHash" | "seq" | "ts"> & { ts?: string },
): Promise<JournalEvent> {
  const existing = await readJournal(filePath);
  const last = existing[existing.length - 1];
  const sealed = sealEvent(event, (last?.seq ?? 0) + 1, last?.hash ?? GENESIS_HASH);
  await appendFile(filePath, `${JSON.stringify(sealed)}\n`, "utf8");
  return sealed;
}

export interface ChainVerification {
  ok: boolean;
  count: number;
  head?: string;
  brokenSeq?: number;
  reason?: string;
}

export function verifyChain(events: JournalEvent[]): ChainVerification {
  let prev = GENESIS_HASH;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (!event) {
      return { ok: false, count: events.length, brokenSeq: i + 1, reason: "missing event" };
    }
    if (event.seq !== i + 1) {
      return { ok: false, count: events.length, brokenSeq: event.seq, reason: "sequence gap" };
    }
    if (event.prevHash !== prev) {
      return { ok: false, count: events.length, brokenSeq: event.seq, reason: "prevHash mismatch" };
    }
    const { hash, ...unsigned } = event;
    if (eventHash(unsigned) !== hash) {
      return { ok: false, count: events.length, brokenSeq: event.seq, reason: "hash mismatch" };
    }
    prev = hash;
  }
  return { ok: true, count: events.length, head: events[events.length - 1]?.hash ?? GENESIS_HASH };
}

export async function writeAuditHead(filePath: string, verification: ChainVerification): Promise<void> {
  await atomicWrite(
    filePath,
    `${JSON.stringify(
      {
        head: verification.head ?? GENESIS_HASH,
        count: verification.count,
        ts: nowIso(),
        ok: verification.ok,
      },
      null,
      2,
    )}\n`,
  );
}

export async function readAuditHead(filePath: string): Promise<{ head: string; count: number } | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as { head: string; count: number };
  } catch {
    return undefined;
  }
}

export async function exportJournalCsv(events: JournalEvent[]): Promise<string> {
  const lines = ["seq,ts,type,taskId,attempt,hash"];
  for (const event of events) {
    lines.push(
      [event.seq, event.ts, event.type, event.taskId ?? "", event.attempt ?? "", event.hash]
        .map((value) => `"${String(value).replaceAll('"', '""')}"`)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export async function writeRawJournal(filePath: string, contents: string): Promise<void> {
  await writeFile(filePath, contents, "utf8");
}
