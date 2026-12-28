import { HarnessError } from "../errors.js";
import type { AdapterSpec, AgentAdapter } from "../types.js";
import { MockAdapter } from "./mock.js";
import { CliAdapter, ShellAdapter } from "./shell.js";

const mock = new MockAdapter();
const shell = new ShellAdapter();
const cli = new CliAdapter();

export function createAdapter(spec: AdapterSpec): AgentAdapter {
  switch (spec.type) {
    case "mock":
      return mock;
    case "shell":
      return shell;
    case "cli":
      return cli;
    default:
      throw new HarnessError("ADAPTER", `Unknown adapter type: ${String((spec as AdapterSpec).type)}`);
  }
}

export function resolveAdapterSpec(
  taskAdapter: AdapterSpec | undefined,
  workflowAdapter: AdapterSpec | undefined,
): AdapterSpec {
  return taskAdapter ?? workflowAdapter ?? { type: "mock", actions: [] };
}
