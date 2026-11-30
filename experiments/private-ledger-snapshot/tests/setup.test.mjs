import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, copyFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const script = fileURLToPath(new URL("../scripts/setup.mjs", import.meta.url));

function setup(compiler, temporaryDirectory = "/tmp") {
  return spawnSync(process.execPath, [script], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      ...(temporaryDirectory === null ? {} : { TMPDIR: temporaryDirectory }),
      ...(compiler ? { NARGO_BIN: compiler } : {}),
      ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
    }, encoding: "utf8", timeout: 120_000,
  });
}

test("reproduces the pinned circuit and key with every compiler check enabled", { timeout: 150_000 }, () => {
  const result = setup(undefined, null);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /8 tests passed/);
  assert.match(result.stdout, /chave verificadora conferidos/);
});

test("refuses an absent compiler or a replacement binary without executing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-proof-compiler-"));
  try {
    const absent = setup(join(dir, "absent"));
    assert.equal(absent.status, 2);
    assert.match(absent.stderr, /NARGO_REQUIRED/);
    const fake = join(dir, "compiler");
    writeFileSync(fake, "not the pinned compiler", { mode: 0o700 });
    const replaced = setup(fake);
    assert.equal(replaced.status, 2);
    assert.match(replaced.stderr, /UNTRUSTED_COMPILER/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a compiler execution failure stops setup even when its binary digest is correct", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-proof-no-exec-"));
  try {
    const compiler = join(dir, "nargo");
    copyFileSync(fileURLToPath(new URL("../.tools/nargo", import.meta.url)), compiler);
    chmodSync(compiler, 0o600);
    const result = setup(compiler);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /CIRCUIT_BUILD_FAILED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
