import { open, readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { atomicWrite } from "./atomic.js";
import { HarnessError } from "./errors.js";
import { nowIso } from "./time.js";
import type { RunLease } from "./types.js";

export interface LeaseOptions {
  runId: string;
  leasePath: string;
  ttlMs?: number;
  heartbeatMs?: number;
  owner?: string;
}

export class LeaseHandle {
  readonly owner: string;
  private timer?: NodeJS.Timeout;
  private released = false;

  constructor(
    private readonly leasePath: string,
    private readonly lease: RunLease,
    private readonly heartbeatMs: number,
  ) {
    this.owner = lease.owner;
  }

  startHeartbeat(): void {
    this.timer = setInterval(() => {
      void this.heartbeat();
    }, this.heartbeatMs);
    this.timer.unref();
  }

  async heartbeat(): Promise<void> {
    if (this.released) return;
    this.lease.heartbeatAt = nowIso();
    await atomicWrite(this.leasePath, `${JSON.stringify(this.lease, null, 2)}\n`);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    if (this.timer) clearInterval(this.timer);
    try {
      const current = await readLease(this.leasePath);
      if (current?.owner === this.lease.owner) {
        await unlink(this.leasePath);
      }
    } catch {
      // already gone
    }
  }
}

export async function acquireLease(options: LeaseOptions): Promise<{ handle: LeaseHandle; takenOver: boolean }> {
  const ttlMs = options.ttlMs ?? Number(process.env.HARNESS_LEASE_TTL_MS ?? 15000);
  const heartbeatMs = options.heartbeatMs ?? Number(process.env.HARNESS_LEASE_HEARTBEAT_MS ?? 2000);
  const owner = options.owner ?? randomBytes(8).toString("hex");
  const lease: RunLease = {
    runId: options.runId,
    pid: process.pid,
    hostname: os.hostname(),
    owner,
    acquiredAt: nowIso(),
    heartbeatAt: nowIso(),
  };

  try {
    const fd = await open(options.leasePath, "wx");
    await fd.writeFile(`${JSON.stringify(lease, null, 2)}\n`, "utf8");
    await fd.close();
    const handle = new LeaseHandle(options.leasePath, lease, heartbeatMs);
    handle.startHeartbeat();
    return { handle, takenOver: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw error;
    }
  }

  const existing = await readLease(options.leasePath);
  if (!existing) {
    await atomicWrite(options.leasePath, `${JSON.stringify(lease, null, 2)}\n`);
    const handle = new LeaseHandle(options.leasePath, lease, heartbeatMs);
    handle.startHeartbeat();
    return { handle, takenOver: true };
  }

  if (isLeaseLive(existing, ttlMs)) {
    throw new HarnessError(
      "LEASE",
      `Run ${options.runId} is leased by pid ${existing.pid} on ${existing.hostname}`,
      3,
    );
  }

  await atomicWrite(options.leasePath, `${JSON.stringify(lease, null, 2)}\n`);
  const handle = new LeaseHandle(options.leasePath, lease, heartbeatMs);
  handle.startHeartbeat();
  return { handle, takenOver: true };
}

export async function readLease(leasePath: string): Promise<RunLease | undefined> {
  try {
    return JSON.parse(await readFile(leasePath, "utf8")) as RunLease;
  } catch {
    return undefined;
  }
}

export function isLeaseLive(lease: RunLease, ttlMs: number): boolean {
  const sameHost = lease.hostname === os.hostname();
  const alive = sameHost ? isPidAlive(lease.pid) : true;
  if (sameHost && !alive) {
    return false;
  }
  const age = Date.now() - Date.parse(lease.heartbeatAt);
  if (age <= ttlMs) {
    return true;
  }
  return alive && sameHost;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function leasePathFor(runDirectory: string): string {
  return path.join(runDirectory, "lease.json");
}
