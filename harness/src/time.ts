export function nowIso(): string {
  return new Date().toISOString();
}

export function elapsedMs(startedAt: string, finishedAt = nowIso()): number {
  return Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
