import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("scheduled ED polling jobs and bindings are retired", async () => {
  const [entry, config] = await Promise.all([
    readFile(path.join(root, "src/index.ts"), "utf8"),
    readFile(path.join(root, "wrangler.jsonc"), "utf8"),
  ]);
  assert.doesNotMatch(entry, /checkGrades|checkHomeworks|ED_CLIENT|SCHOOL_DATA/);
  assert.doesNotMatch(config, /"binding"\s*:\s*"ED_CLIENT"|"binding"\s*:\s*"SCHOOL_DATA"/);
  assert.doesNotMatch(entry, /which\s*===\s*"grades"|which\s*===\s*"homeworks"/);
});
