import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadManifest } from "../src/manifest.js";
import { parseYaml } from "../src/yaml.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const harnessRoot = path.resolve(here, "..", "..");

test("loads the quickstart JSON workflow", async () => {
  const manifest = await loadManifest(path.join(harnessRoot, "examples", "quickstart", "workflow.json"));
  assert.equal(manifest.name, "quickstart");
  assert.equal(manifest.tasks.length, 4);
});

test("loads the quickstart YAML workflow", async () => {
  const manifest = await loadManifest(path.join(harnessRoot, "examples", "quickstart", "workflow.yaml"));
  assert.equal(manifest.name, "quickstart-yaml");
  assert.equal(manifest.tasks[0]?.id, "write-lib");
});

test("parses nested YAML lists and inline arrays", () => {
  const parsed = parseYaml(`
name: sample
tasks:
  - id: a
    dependsOn: [b]
    verify:
      - type: files
        required: [src/a.js]
`) as { name: string; tasks: Array<{ id: string; dependsOn: string[] }> };
  assert.equal(parsed.name, "sample");
  assert.equal(parsed.tasks[0]?.id, "a");
  assert.deepEqual(parsed.tasks[0]?.dependsOn, ["b"]);
});
