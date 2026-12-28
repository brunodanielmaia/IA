import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { git } from "../src/exec.js";

export async function createTempRepo(prefix = "harness-test-"): Promise<string> {
  const repo = await mkdtemp(path.join(os.tmpdir(), prefix));
  await git(["init"], repo);
  await git(["config", "user.email", "harness@localhost"], repo);
  await git(["config", "user.name", "Harness"], repo);
  await git(["config", "commit.gpgsign", "false"], repo);
  await writeFile(path.join(repo, "README.md"), "temp repo\n", "utf8");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "src", ".gitkeep"), "", "utf8");
  await git(["add", "-A"], repo);
  await git(["commit", "-m", "chore: seed"], repo);
  return repo;
}

export async function writeManifest(repo: string, manifest: unknown, name = "workflow.json"): Promise<string> {
  const target = path.join(repo, name);
  await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return target;
}

export function stateDirFor(repo: string): string {
  return path.join(repo, ".harness");
}
