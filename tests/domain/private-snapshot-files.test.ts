import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, statSync, readFileSync, mkdirSync, existsSync, readdirSync, openSync, renameSync, linkSync, chmodSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readJson, writeJsonExclusive, createPrivateDirectory } from "../../experiments/private-ledger-snapshot/lib/files.ts";
import { childEnvironment } from "../../src/lib/server/child-environment.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  return { ...fs, openSync: vi.fn(fs.openSync), linkSync: vi.fn(fs.linkSync), constants: { ...fs.constants, O_NOFOLLOW: undefined } };
});

test("passes only portable runtime environment variables to proof children", () => {
  assert.deepEqual(childEnvironment({
    Path: "native-path", USERPROFILE: "profile", SystemRoot: "system", windir: "windows",
    TEMP: "temp", TMP: "tmp", TMPDIR: "tmpdir", HOME: "home",
    API_KEY: "secret", NODE_OPTIONS: "--require=untrusted", OPENROUTER_API_KEY: "secret",
  }), {
    PATH: "native-path", USERPROFILE: "profile", SystemRoot: "system", WINDIR: "windows",
    TEMP: "temp", TMP: "tmp", TMPDIR: "tmpdir", HOME: "home",
  });
  assert.deepEqual(childEnvironment({}), { TMPDIR: tmpdir() });
});

function directory() {
  const path = mkdtempSync(join(tmpdir(), "mb-proof-files-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("bounds JSON inputs and refuses directories and malformed documents without O_NOFOLLOW", () => {
  const dir = directory();
  const path = join(dir, "input.json");
  writeFileSync(path, '{"ok":true}');
  assert.deepEqual(readJson(path, 32), { ok: true });
  assert.throws(() => readJson(path, 2), /INVALID_PROOF_FILE/);
  assert.throws(() => readJson(dir, 32), /INVALID_PROOF_FILE/);
  assert.throws(() => readJson(join(dir, "missing"), 32), /INVALID_PROOF_FILE/);
  writeFileSync(path, "not json");
  assert.throws(() => readJson(path, 32), /INVALID_PROOF_FILE/);
});

test("refuses symbolic links without O_NOFOLLOW and never overwrites their targets", (context) => {
  const dir = directory();
  const path = join(dir, "target.json");
  const link = join(dir, "link.json");
  writeFileSync(path, '{"ok":true}');
  try { symlinkSync(path, link); }
  catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      context.skip("Windows requires symlink privileges for this test.");
      return;
    }
    throw error;
  }
  assert.throws(() => readJson(link, 32), /INVALID_PROOF_FILE/);
  assert.throws(() => writeJsonExclusive(link, {}), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
  assert.equal(readFileSync(path, "utf8"), '{"ok":true}');
});

test("refuses a file replaced between lstat and open without O_NOFOLLOW", () => {
  const dir = directory();
  const path = join(dir, "input.json");
  const replacement = join(dir, "replacement.json");
  writeFileSync(path, '{"original":true}');
  writeFileSync(replacement, '{"redirected":true}');
  const nativeOpen = vi.mocked(openSync).getMockImplementation()!;
  vi.mocked(openSync).mockImplementationOnce((...args) => {
    renameSync(replacement, path);
    return nativeOpen(...args);
  });
  assert.throws(() => readJson(path, 64), /INVALID_PROOF_FILE/);
});

test("creates private files exclusively without overwriting existing data", () => {
  const dir = directory();
  const path = join(dir, "private.json");
  writeJsonExclusive(path, { witness: "synthetic" });
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  const before = readFileSync(path, "utf8");
  assert.throws(() => writeJsonExclusive(path, { replaced: true }), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(readdirSync(dir), ["private.json"]);
});

test("creates only a new private directory and rejects an existing destination", () => {
  const dir = directory();
  const output = join(dir, "export");
  createPrivateDirectory(output);
  if (process.platform !== "win32") assert.equal(statSync(output).mode & 0o777, 0o700);
  assert.throws(() => createPrivateDirectory(output), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
  const nested = join(dir, "existing"); mkdirSync(nested);
  assert.throws(() => createPrivateDirectory(nested), /PROOF_OUTPUT_EXISTS_OR_UNWRITABLE/);
});

test.skipIf(process.platform === "win32")("a POSIX file-size limit never publishes a partial destination or leaves its temporary file", () => {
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
    env: { ...childEnvironment(), NODE_ENV: "test" }, windowsHide: true, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(dir), []);
});

test("refuses a replaced staging inode instead of reporting a successful publication", () => {
  const dir = directory(); const destination = join(dir, "output.json");
  const nativeLink = vi.mocked(linkSync).getMockImplementation()!;
  vi.mocked(linkSync).mockImplementationOnce((source, target) => {
    rmSync(source);
    writeFileSync(source, '{"attacker":true}', { mode: 0o600 });
    return nativeLink(source, target);
  });
  assert.throws(() => writeJsonExclusive(destination, { trusted: true }), /PROOF_OUTPUT/);
});

test.skipIf(process.platform === "win32")("refuses publishing secret artifacts in a directory writable by other principals", () => {
  const dir = directory(); chmodSync(dir, 0o777);
  assert.throws(() => writeJsonExclusive(join(dir, "output.json"), { trusted: true }), /PROOF_OUTPUT/);
  assert.deepEqual(readdirSync(dir), []);
});
