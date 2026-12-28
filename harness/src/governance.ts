import { matchesAny } from "./glob.js";
import type {
  ChangeSet,
  GovernanceDecision,
  GovernanceRule,
  PolicyAction,
  TaskSpec,
  WorkflowManifest,
} from "./types.js";

const ACTION_RANK: Record<PolicyAction, number> = {
  allow: 0,
  require_approval: 1,
  deny: 2,
};

export function evaluateGovernance(
  manifest: WorkflowManifest,
  task: TaskSpec,
  changes: ChangeSet,
): GovernanceDecision {
  const rules = manifest.governance?.rules ?? [];
  let winner: GovernanceDecision = {
    action: manifest.governance?.default ?? "allow",
    reason: "default policy",
  };

  for (const rule of rules) {
    if (!ruleMatches(rule, task, changes)) {
      continue;
    }
    if (ACTION_RANK[rule.action] >= ACTION_RANK[winner.action]) {
      winner = {
        action: rule.action,
        ruleId: rule.id,
        reason: describeRule(rule, task, changes),
      };
    }
  }
  return winner;
}

function ruleMatches(rule: GovernanceRule, task: TaskSpec, changes: ChangeSet): boolean {
  const taskFilter = rule.tasks && rule.tasks.length > 0 ? rule.tasks.includes(task.id) : true;
  if (!taskFilter) {
    return false;
  }

  const hasPath = Boolean(rule.paths && rule.paths.length > 0);
  const hasOps = Boolean(rule.operations && rule.operations.length > 0);
  const hasTasks = Boolean(rule.tasks && rule.tasks.length > 0);

  if (!hasPath && !hasOps && hasTasks) {
    return true;
  }

  const pathHit = hasPath ? changes.files.some((file) => matchesAny(rule.paths, file)) : false;
  const opHit = hasOps
    ? (task.operations ?? []).some((operation) => (rule.operations ?? []).includes(operation))
    : false;

  if (hasPath && hasOps) {
    return pathHit || opHit;
  }
  if (hasPath) {
    return pathHit;
  }
  if (hasOps) {
    return opHit;
  }
  return hasTasks;
}

function describeRule(rule: GovernanceRule, task: TaskSpec, changes: ChangeSet): string {
  const parts = [`rule ${rule.id} => ${rule.action}`];
  if (rule.operations?.length) {
    parts.push(`operations=${(task.operations ?? []).join(",") || "none"}`);
  }
  if (rule.paths?.length) {
    const hits = changes.files.filter((file) => matchesAny(rule.paths, file));
    parts.push(`paths=${hits.join(",") || "none"}`);
  }
  return parts.join("; ");
}
