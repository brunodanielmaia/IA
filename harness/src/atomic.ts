import { open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";

export async function atomicWrite(target: string, data: string): Promise<void> {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, target);
  await fsyncDir(dir);
  await removeStaleTemps(dir, path.basename(target));
}

export async function removeStaleTemps(dir: string, basename?: string): Promise<void> {
  let entries: string[] = [];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const isTemp = entry.endsWith(".tmp") || entry.includes(".tmp");
    if (!isTemp) continue;
    if (basename && !entry.includes(basename) && !entry.startsWith(`.${basename}`)) {
      continue;
    }
    try {
      await unlink(path.join(dir, entry));
    } catch {
      // ignore races with concurrent writers
    }
  }
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is not supported on every filesystem.
  }
}
