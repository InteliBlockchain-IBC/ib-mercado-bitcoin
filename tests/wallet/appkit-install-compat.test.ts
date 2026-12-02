import { test, expect, onTestFinished } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const script = resolve("scripts/security/appkit-zod4-compat.mjs");
const baselineHash = "11e8d0910a5079c954bc94241a6f2a87e6198d7f21d44f05dd235fc8733e8b1c";
const appliedHash = "4c7bdc5525724abdc138bdbfc190a54e5b9a6567e5ecb276a03f2045ea8507f1";

async function fixture(version = "1.8.19", zodVersion = "4.6.7") {
  const root = await mkdtemp(join(tmpdir(), "mb-appkit-installer-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "node_modules/@reown/appkit-wallet");
  const zodRoot = join(root, "node_modules/zod");
  await mkdir(join(packageRoot, "dist/esm/src"), { recursive: true });
  await mkdir(zodRoot, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ version }));
  await writeFile(join(zodRoot, "package.json"), JSON.stringify({ version: zodVersion }));
  const applied = await readFile("node_modules/@reown/appkit-wallet/dist/esm/src/W3mFrameSchema.js", "utf8");
  expect(createHash("sha256").update(applied).digest("hex")).toBe(appliedHash);
  const baseline = applied.replace("params: z.any().optional()\n", "params: z.any()\n")
    .replace("params: z.any().optional()\n", "params: z.any()\n")
    .replace("payload: RpcResponse.optional() }", "payload: RpcResponse }")
    .replaceAll(".email({ pattern: zod3EmailPattern })", ".email()")
    .replace(/^const zod3EmailPattern.*\n/m, "");
  expect(createHash("sha256").update(baseline).digest("hex")).toBe(baselineHash);
  const target = join(packageRoot, "dist/esm/src/W3mFrameSchema.js");
  await writeFile(target, baseline);
  return { root, target, baseline, applied };
}

test("installer applies only exact baseline and repeated install is byte-idempotent", async () => {
  const { root, target, applied } = await fixture();
  const first = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  expect(first.status, first.stderr).toBe(0);
  expect(await readFile(target, "utf8")).toBe(applied);
  const second = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  expect(second.status, second.stderr).toBe(0);
  expect(second.stdout).toContain("already applied");
  expect(await readFile(target, "utf8")).toBe(applied);
});

test("installer rejects unknown source without changing it", async () => {
  const { root, target, baseline } = await fixture();
  const unknown = `${baseline}\n// changed upstream\n`;
  await writeFile(target, unknown);
  const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Unrecognized AppKit schema");
  expect(await readFile(target, "utf8")).toBe(unknown);
});

test.each([["1.8.20", "4.6.7"], ["1.8.19", "3.22.4"], ["1.8.19", "4.6.6"]])("installer rejects unreviewed versions %s / %s", async (version, zodVersion) => {
  const { root, target, baseline } = await fixture(version, zodVersion);
  expect(spawnSync(process.execPath, [script], { cwd: root }).status).not.toBe(0);
  expect(await readFile(target, "utf8")).toBe(baseline);
});
