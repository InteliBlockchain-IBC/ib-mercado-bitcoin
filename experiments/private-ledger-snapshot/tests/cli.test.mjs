import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "../../../src/lib/server/child-environment.ts";
const cli = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: {
      ...childEnvironment(),
      ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
    }, windowsHide: true, encoding: "utf8", timeout: 15_000,
  });
}

test("requires explicit known commands and exact nonduplicated flags", () => {
  for (const args of [[], ["unknown"], ["demo", "--wallet", "real"], ["verify"],
    ["prove", "--snapshot", "x", "--snapshot", "y"],
    ["export", "--database", "x", "--account-id", "x", "--out", "x", "--unexpected", "yes"]]) {
    const result = run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /INVALID_COMMAND/);
    assert.doesNotMatch(result.stdout, /PROOF_VALID/);
  }
});

test("reports malformed or unavailable inputs without disclosing private contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-proof-cli-"));
  try {
    const path = join(dir, "secret.json");
    const marker = "PRIVATE_TEST_MARKER_DO_NOT_LOG";
    writeFileSync(path, marker);
    const malformed = run(["prove", "--snapshot", path, "--out", join(dir, "proof.json")]);
    assert.equal(malformed.status, 2);
    assert.doesNotMatch(malformed.stderr + malformed.stdout, new RegExp(marker));
    const missing = run(["verify", "--proof", join(dir, "missing"), "--expected", path]);
    assert.equal(missing.status, 2);
    assert.doesNotMatch(missing.stdout, /PROOF_VALID/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unusable private snapshot is an input failure, not a verdict about a proof", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-proof-invalid-source-"));
  try {
    const snapshot = join(dir, "snapshot.json");
    writeFileSync(snapshot, JSON.stringify({ unexpected: true }));
    const result = run(["prove", "--snapshot", snapshot, "--out", join(dir, "proof.json")]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /PROOF_UNAVAILABLE/);
    assert.doesNotMatch(result.stdout, /PROOF_VALID/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
