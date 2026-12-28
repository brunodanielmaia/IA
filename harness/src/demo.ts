import { cp, mkdtemp, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "./exec.js";
import { startRun } from "./coordinator.js";
import type { RunState } from "./types.js";

export async function runDemo(): Promise<RunState> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const harnessRoot = path.resolve(here, "..", "..");
  const fixture = path.join(harnessRoot, "examples", "quickstart", "fixture");
  const manifest = path.join(harnessRoot, "examples", "quickstart", "workflow.json");
  const repoPath = await mkdtemp(path.join(os.tmpdir(), "harness-demo-"));
  await mkdir(repoPath, { recursive: true });
  await cp(fixture, repoPath, { recursive: true });
  await git(["init"], repoPath);
  await git(["config", "user.email", "harness@localhost"], repoPath);
  await git(["config", "user.name", "Harness"], repoPath);
  await git(["config", "commit.gpgsign", "false"], repoPath);
  await git(["add", "-A"], repoPath);
  await git(["commit", "-m", "chore: seed demo repository"], repoPath);
  return startRun({
    manifestPath: manifest,
    repoPath,
    stateDir: path.join(repoPath, ".harness"),
  });
}
