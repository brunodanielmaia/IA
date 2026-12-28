import type { PolicyLintFinding, WorkflowManifest } from "./types.js";

export function lintPolicy(manifest: WorkflowManifest): PolicyLintFinding[] {
  const findings: PolicyLintFinding[] = [];
  const rules = manifest.governance?.rules ?? [];
  const ids = new Set<string>();
  const taskIds = new Set(manifest.tasks.map((task) => task.id));

  for (const rule of rules) {
    if (ids.has(rule.id)) {
      findings.push({
        severity: "error",
        code: "duplicate_rule_id",
        message: `Duplicate rule id ${rule.id}`,
        ruleId: rule.id,
      });
    }
    ids.add(rule.id);

    const empty = !(rule.paths?.length || rule.operations?.length || rule.tasks?.length);
    if (empty) {
      findings.push({
        severity: "warning",
        code: "never_matches",
        message: `Rule ${rule.id} has no paths, operations, or tasks`,
        ruleId: rule.id,
      });
    }
    for (const taskId of rule.tasks ?? []) {
      if (!taskIds.has(taskId)) {
        findings.push({
          severity: "warning",
          code: "unknown_task",
          message: `Rule ${rule.id} references unknown task ${taskId}`,
          ruleId: rule.id,
        });
      }
    }
    for (const pattern of rule.paths ?? []) {
      if (!pattern || pattern.includes("[")) {
        findings.push({
          severity: "error",
          code: "invalid_glob",
          message: `Rule ${rule.id} has an invalid glob ${pattern}`,
          ruleId: rule.id,
        });
      }
    }
  }

  for (let i = 0; i < rules.length; i += 1) {
    for (let j = i + 1; j < rules.length; j += 1) {
      const a = rules[i];
      const b = rules[j];
      if (!a || !b) continue;
      if (overlaps(a.paths, b.paths) || overlaps(a.operations, b.operations) || overlaps(a.tasks, b.tasks)) {
        if ((a.action === "allow" && b.action === "deny") || (a.action === "deny" && b.action === "allow")) {
          findings.push({
            severity: "warning",
            code: "contradictory_rules",
            message: `Rules ${a.id} and ${b.id} allow and deny the same target; deny wins`,
            ruleId: a.id,
          });
        }
        if (a.action === b.action) {
          findings.push({
            severity: "warning",
            code: "shadowed_rule",
            message: `Rules ${a.id} and ${b.id} overlap with the same action`,
            ruleId: b.id,
          });
        }
      }
    }
  }

  for (const rule of rules.filter((item) => item.action === "require_approval")) {
    const reachable = (rule.tasks ?? []).some((id) => taskIds.has(id)) || Boolean(rule.paths?.length || rule.operations?.length);
    if (!reachable) {
      findings.push({
        severity: "warning",
        code: "unreachable_approval",
        message: `Approval rule ${rule.id} has no reachable task`,
        ruleId: rule.id,
      });
    }
  }

  return findings;
}

function overlaps(a?: string[], b?: string[]): boolean {
  if (!a?.length || !b?.length) return false;
  return a.some((item) => b.includes(item));
}

export function lintHasErrors(findings: PolicyLintFinding[]): boolean {
  return findings.some((item) => item.severity === "error");
}
