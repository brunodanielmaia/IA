import { readFile } from "node:fs/promises";
import path from "node:path";
import { HarnessError } from "./errors.js";
import type {
  AdapterSpec,
  GovernanceRule,
  PolicyAction,
  TaskSpec,
  VerifyGate,
  WorkflowManifest,
} from "./types.js";
import { parseYaml } from "./yaml.js";

export async function loadManifest(manifestPath: string): Promise<WorkflowManifest> {
  const absolute = path.resolve(manifestPath);
  const raw = await readFile(absolute, "utf8");
  const ext = path.extname(absolute).toLowerCase();
  let parsed: unknown;
  if (ext === ".yaml" || ext === ".yml") {
    parsed = parseYaml(raw);
  } else {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new HarnessError(
        "MANIFEST",
        `Invalid JSON in ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return validateManifest(parsed, absolute);
}

export function validateManifest(input: unknown, source = "manifest"): WorkflowManifest {
  if (!isRecord(input)) {
    throw new HarnessError("MANIFEST", `${source} must be an object`);
  }
  const name = expectString(input.name, `${source}.name`);
  const tasksRaw = input.tasks;
  if (!Array.isArray(tasksRaw) || tasksRaw.length === 0) {
    throw new HarnessError("MANIFEST", `${source}.tasks must be a non-empty array`);
  }

  const tasks = tasksRaw.map((task, index) => validateTask(task, `${source}.tasks[${index}]`));
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) {
      throw new HarnessError("MANIFEST", `Duplicate task id: ${task.id}`);
    }
    ids.add(task.id);
  }
  for (const task of tasks) {
    for (const dep of task.dependsOn ?? []) {
      if (!ids.has(dep)) {
        throw new HarnessError("MANIFEST", `Task ${task.id} depends on unknown task ${dep}`);
      }
      if (dep === task.id) {
        throw new HarnessError("MANIFEST", `Task ${task.id} cannot depend on itself`);
      }
    }
  }
  detectCycle(tasks);

  const concurrency = input.concurrency === undefined ? 2 : expectPositiveInt(input.concurrency, `${source}.concurrency`);
  const manifest: WorkflowManifest = {
    name,
    tasks,
    concurrency,
  };

  if (input.version !== undefined) {
    manifest.version = expectPositiveInt(input.version, `${source}.version`);
  }
  if (input.workspace !== undefined) {
    if (!isRecord(input.workspace)) {
      throw new HarnessError("MANIFEST", `${source}.workspace must be an object`);
    }
    manifest.workspace = {};
    if (input.workspace.mode !== undefined) {
      const mode = expectString(input.workspace.mode, `${source}.workspace.mode`);
      if (mode !== "worktree" && mode !== "directory") {
        throw new HarnessError("MANIFEST", `${source}.workspace.mode must be worktree or directory`);
      }
      manifest.workspace.mode = mode;
    }
    if (input.workspace.repo !== undefined) {
      manifest.workspace.repo = expectString(input.workspace.repo, `${source}.workspace.repo`);
    }
    if (input.workspace.baseRef !== undefined) {
      manifest.workspace.baseRef = expectString(input.workspace.baseRef, `${source}.workspace.baseRef`);
    }
  }
  if (input.adapter !== undefined) {
    manifest.adapter = validateAdapter(input.adapter, `${source}.adapter`);
  }
  if (input.defaults !== undefined) {
    if (!isRecord(input.defaults)) {
      throw new HarnessError("MANIFEST", `${source}.defaults must be an object`);
    }
    manifest.defaults = {};
    if (input.defaults.timeoutMs !== undefined) {
      manifest.defaults.timeoutMs = expectPositiveInt(input.defaults.timeoutMs, `${source}.defaults.timeoutMs`);
    }
    if (input.defaults.retries !== undefined) {
      manifest.defaults.retries = expectNonNegativeInt(input.defaults.retries, `${source}.defaults.retries`);
    }
  }
  if (input.governance !== undefined) {
    if (!isRecord(input.governance)) {
      throw new HarnessError("MANIFEST", `${source}.governance must be an object`);
    }
    manifest.governance = {};
    if (input.governance.default !== undefined) {
      manifest.governance.default = validateAction(input.governance.default, `${source}.governance.default`);
    }
    if (input.governance.rules !== undefined) {
      if (!Array.isArray(input.governance.rules)) {
        throw new HarnessError("MANIFEST", `${source}.governance.rules must be an array`);
      }
      manifest.governance.rules = input.governance.rules.map((rule, index) =>
        validateRule(rule, `${source}.governance.rules[${index}]`),
      );
    }
  }
  return manifest;
}

function validateTask(input: unknown, source: string): TaskSpec {
  if (!isRecord(input)) {
    throw new HarnessError("MANIFEST", `${source} must be an object`);
  }
  const task: TaskSpec = {
    id: expectString(input.id, `${source}.id`),
  };
  if (input.name !== undefined) task.name = expectString(input.name, `${source}.name`);
  if (input.prompt !== undefined) task.prompt = expectString(input.prompt, `${source}.prompt`);
  if (input.timeoutMs !== undefined) task.timeoutMs = expectPositiveInt(input.timeoutMs, `${source}.timeoutMs`);
  if (input.retries !== undefined) task.retries = expectNonNegativeInt(input.retries, `${source}.retries`);
  if (input.dependsOn !== undefined) {
    if (!Array.isArray(input.dependsOn) || input.dependsOn.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.dependsOn must be an array of strings`);
    }
    task.dependsOn = input.dependsOn as string[];
  }
  if (input.operations !== undefined) {
    if (!Array.isArray(input.operations) || input.operations.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.operations must be an array of strings`);
    }
    task.operations = input.operations as string[];
  }
  if (input.adapter !== undefined) {
    task.adapter = validateAdapter(input.adapter, `${source}.adapter`);
  }
  if (input.verify !== undefined) {
    if (!Array.isArray(input.verify)) {
      throw new HarnessError("MANIFEST", `${source}.verify must be an array`);
    }
    task.verify = input.verify.map((gate, index) => validateGate(gate, `${source}.verify[${index}]`));
  }
  return task;
}

function validateAdapter(input: unknown, source: string): AdapterSpec {
  if (!isRecord(input)) {
    throw new HarnessError("MANIFEST", `${source} must be an object`);
  }
  const type = expectString(input.type, `${source}.type`);
  if (type !== "mock" && type !== "shell" && type !== "cli") {
    throw new HarnessError("MANIFEST", `${source}.type must be mock, shell, or cli`);
  }
  const spec: AdapterSpec = { type };
  if (input.command !== undefined) spec.command = expectString(input.command, `${source}.command`);
  if (input.prompt !== undefined) spec.prompt = expectString(input.prompt, `${source}.prompt`);
  if (input.delayMs !== undefined) spec.delayMs = expectNonNegativeInt(input.delayMs, `${source}.delayMs`);
  if (input.failUntilAttempt !== undefined) {
    spec.failUntilAttempt = expectNonNegativeInt(input.failUntilAttempt, `${source}.failUntilAttempt`);
  }
  if (input.failWith !== undefined) spec.failWith = expectString(input.failWith, `${source}.failWith`);
  if (input.cli !== undefined) {
    const cli = expectString(input.cli, `${source}.cli`);
    if (cli !== "claude" && cli !== "codex" && cli !== "grok" && cli !== "cursor" && cli !== "custom") {
      throw new HarnessError("MANIFEST", `${source}.cli is not supported`);
    }
    spec.cli = cli;
  }
  if (input.args !== undefined) {
    if (!Array.isArray(input.args) || input.args.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.args must be an array of strings`);
    }
    spec.args = input.args as string[];
  }
  if (input.env !== undefined) {
    if (!isRecord(input.env)) {
      throw new HarnessError("MANIFEST", `${source}.env must be an object`);
    }
    spec.env = {};
    for (const [key, value] of Object.entries(input.env)) {
      spec.env[key] = expectString(value, `${source}.env.${key}`);
    }
  }
  if (input.actions !== undefined) {
    if (!Array.isArray(input.actions)) {
      throw new HarnessError("MANIFEST", `${source}.actions must be an array`);
    }
    spec.actions = input.actions as AdapterSpec["actions"];
  }
  if (type === "shell" && !spec.command) {
    throw new HarnessError("MANIFEST", `${source}.command is required for shell adapters`);
  }
  return spec;
}

function validateGate(input: unknown, source: string): VerifyGate {
  if (!isRecord(input)) {
    throw new HarnessError("MANIFEST", `${source} must be an object`);
  }
  const type = expectString(input.type, `${source}.type`);
  if (type !== "command" && type !== "files" && type !== "diff" && type !== "reviewer") {
    throw new HarnessError("MANIFEST", `${source}.type must be command, files, diff, or reviewer`);
  }
  const gate: VerifyGate = { type };
  if (input.command !== undefined) gate.command = expectString(input.command, `${source}.command`);
  if (input.timeoutMs !== undefined) gate.timeoutMs = expectPositiveInt(input.timeoutMs, `${source}.timeoutMs`);
  if (input.maxFiles !== undefined) gate.maxFiles = expectNonNegativeInt(input.maxFiles, `${source}.maxFiles`);
  if (input.required !== undefined) {
    if (!Array.isArray(input.required) || input.required.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.required must be an array of strings`);
    }
    gate.required = input.required as string[];
  }
  if (input.forbidden !== undefined) {
    if (!Array.isArray(input.forbidden) || input.forbidden.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.forbidden must be an array of strings`);
    }
    gate.forbidden = input.forbidden as string[];
  }
  if (input.adapter !== undefined) {
    gate.adapter = validateAdapter(input.adapter, `${source}.adapter`);
  }
  if (type === "command" && !gate.command) {
    throw new HarnessError("MANIFEST", `${source}.command is required`);
  }
  if (type === "reviewer" && !gate.adapter && !gate.command) {
    throw new HarnessError("MANIFEST", `${source} reviewer needs adapter or command`);
  }
  return gate;
}

function validateRule(input: unknown, source: string): GovernanceRule {
  if (!isRecord(input)) {
    throw new HarnessError("MANIFEST", `${source} must be an object`);
  }
  const rule: GovernanceRule = {
    id: expectString(input.id, `${source}.id`),
    action: validateAction(input.action, `${source}.action`),
  };
  if (input.paths !== undefined) {
    if (!Array.isArray(input.paths) || input.paths.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.paths must be an array of strings`);
    }
    rule.paths = input.paths as string[];
  }
  if (input.operations !== undefined) {
    if (!Array.isArray(input.operations) || input.operations.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.operations must be an array of strings`);
    }
    rule.operations = input.operations as string[];
  }
  if (input.tasks !== undefined) {
    if (!Array.isArray(input.tasks) || input.tasks.some((item) => typeof item !== "string")) {
      throw new HarnessError("MANIFEST", `${source}.tasks must be an array of strings`);
    }
    rule.tasks = input.tasks as string[];
  }
  return rule;
}

function validateAction(input: unknown, source: string): PolicyAction {
  const action = expectString(input, source);
  if (action !== "allow" && action !== "require_approval" && action !== "deny") {
    throw new HarnessError("MANIFEST", `${source} must be allow, require_approval, or deny`);
  }
  return action;
}

function detectCycle(tasks: TaskSpec[]): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(tasks.map((task) => [task.id, task]));

  const visit = (id: string, stack: string[]): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new HarnessError("MANIFEST", `Cycle detected: ${[...stack, id].join(" -> ")}`);
    }
    visiting.add(id);
    const task = byId.get(id);
    for (const dep of task?.dependsOn ?? []) {
      visit(dep, [...stack, id]);
    }
    visiting.delete(id);
    visited.add(id);
  };

  for (const task of tasks) {
    visit(task.id, []);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectString(value: unknown, source: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HarnessError("MANIFEST", `${source} must be a non-empty string`);
  }
  return value;
}

function expectPositiveInt(value: unknown, source: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new HarnessError("MANIFEST", `${source} must be a positive integer`);
  }
  return value;
}

function expectNonNegativeInt(value: unknown, source: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HarnessError("MANIFEST", `${source} must be a non-negative integer`);
  }
  return value;
}
