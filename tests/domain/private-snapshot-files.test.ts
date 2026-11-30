import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, statSync, readFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readJson, writeJsonExclusive, createPrivateDirectory } from "../../experiments/private-ledger-snapshot/lib/files.ts";

function directory() {
  const path = mkdtempSync(join(tmpdir(), "mb-proof-files-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("bounds JSON inputs and refuses directories, symlinks and malformed documents", () => {
  const dir = directory();
  const path = join(dir, "input.json");
  writeFileSync(path, '{"ok":true}');
  assert.deepEqual(readJson(path, 32), { ok: true });
  assert.throws(() => readJson(path, 2), /INVALID_PROOF_FILE/);
  assert.throws(() => readJson(dir, 32), /INVALID_PROOF_FILE/);
  assert.throws(() => readJson(join(dir, "missing"), 32), /INVALID_PROOF_FILE/);
  const link = join(dir, "link.json"); symlinkSync(path, link);
  assert.throws(() => readJson(link, 32), /INVALID_PROOF_FILE/);
  writeFileSync(path, "not json");
  assert.throws(() => readJson(path, 32), /INVALID_PROOF_FILE/);
});

test("creates private files exclusively without overwriting existing data", () => {
  const dir = directory();
  const path = join(dir, "private.json");
  writeJsonExclusive(path, { witness: "synthetic" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const before = readFileSync(path, "utf8");
  assert.throws(() => writeJsonExclusive(path, { replaced: true }), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
  assert.equal(readFileSync(path, "utf8"), before);
  const link = join(dir, "link.json"); symlinkSync(path, link);
  assert.throws(() => writeJsonExclusive(link, {}), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
});

test("creates only a new private directory and rejects an existing destination", () => {
  const dir = directory();
  const output = join(dir, "export");
  createPrivateDirectory(output);
  assert.equal(statSync(output).mode & 0o777, 0o700);
  assert.throws(() => createPrivateDirectory(output), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
  const nested = join(dir, "existing"); mkdirSync(nested);
  assert.throws(() => createPrivateDirectory(nested), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
});

test("a failed write never publishes a partial destination or leaves its private temporary file", () => {
  const dir = directory();
  const path = join(dir, "interrupted.json");
  const moduleUrl = new URL("../../experiments/private-ledger-snapshot/lib/files.ts", import.meta.url).href;
  const code = `
    import { existsSync } from "node:fs";
    import { writeJsonExclusive } from ${JSON.stringify(moduleUrl)};
    let rejected = false;
    try { writeJsonExclusive(process.argv[1], { synthetic: "x".repeat(10000) }); } catch { rejected = true; }
    process.exitCode = !rejected ? 8 : existsSync(process.argv[1]) ? 9 : 0;
  `;
  const result = spawnSync("bash", ["-c", 'ulimit -c 0; ulimit -f 1; exec "$@"', "limited-writer",
    process.execPath, "--input-type=module", "-e", code, path], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: "/tmp", NODE_ENV: "test" }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(dir), []);
});
