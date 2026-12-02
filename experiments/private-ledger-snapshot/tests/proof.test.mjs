import { syntheticLedger } from "../../../tests/helpers/synthetic-ledger.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Ledger } from "../../../src/lib/domain/ledger.ts";
import { captureLedgerSnapshot } from "../../../src/lib/domain/private-snapshot-reader.ts";
import { publicSnapshot, expectedPublicInputs } from "../../../src/lib/domain/private-snapshot.ts";
import { proveSnapshot, verifySnapshotProof } from "../lib/proof.mjs";
import { readJson, writeJsonExclusive } from "../lib/files.ts";
import { childEnvironment } from "../../../src/lib/server/child-environment.ts";

const cli = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));

test("proves an actual reserved ledger snapshot and independently rejects altered public values and proof", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-zk-crypto-"));
  const path = join(dir, "synthetic.sqlite");
  const ledger = syntheticLedger(path);
  try {
    ledger.requestCode("synthetic@example.com", 1_000);
    const { token } = ledger.login("synthetic@example.com", "123456", 1_000);
    const accountId = ledger.accountForSession(token, 1_000);
    assert.ok(accountId);
    await ledger.activateWallet(accountId);
    await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1000" }, "zk-end-to-end", 1_000);
    const before = ledger.state(accountId);
    const snapshot = captureLedgerSnapshot(path, accountId);
    const expected = publicSnapshot(snapshot);
    const proof = await proveSnapshot(snapshot);
    assert.equal(await verifySnapshotProof(proof, expected), true);
    assert.deepEqual(ledger.state(accountId), before);
    assert.equal(JSON.stringify(proof).includes(snapshot.witness.salt), false);
    assert.equal(JSON.stringify(proof).includes("synthetic@example.com"), false);

    const exported = join(dir, "exported");
    const cliEnv = {
      ...childEnvironment(),
      ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
    };
    const exportResult = spawnSync(process.execPath, [cli, "export", "--database", path, "--account-id", accountId, "--out", exported], {
      env: cliEnv, windowsHide: true, encoding: "utf8", timeout: 15_000,
    });
    assert.equal(exportResult.status, 0, exportResult.stderr);
    const exportedSnapshot = readJson(join(exported, "snapshot.private.json"), 8_192);
    const exportedExpected = readJson(join(exported, "expected.json"), 2_048);
    assert.deepEqual(exportedSnapshot.witness.buckets, snapshot.witness.buckets);
    assert.deepEqual(ledger.state(accountId), before);
    const exportedProofPath = join(dir, "exported.proof.json");
    const proveResult = spawnSync(process.execPath, [cli, "prove", "--snapshot", join(exported, "snapshot.private.json"), "--out", exportedProofPath], {
      env: cliEnv, windowsHide: true, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(proveResult.status, 0, proveResult.stderr);
    assert.equal(await verifySnapshotProof(readJson(exportedProofPath, 32_768), exportedExpected), true);

    const proofPath = join(dir, "proof.json");
    const expectedPath = join(dir, "expected.json");
    writeJsonExclusive(proofPath, proof);
    writeJsonExclusive(expectedPath, expected);
    const result = spawnSync(process.execPath, [cli, "verify", "--proof", proofPath, "--expected", expectedPath], {
      env: cliEnv, windowsHide: true, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PROOF_VALID/);

    for (const change of [{ snapshotId: "ff".repeat(16) }, { environment: "ff".repeat(32) }, { commitment: "ff".repeat(32) }]) {
      const alteredExpected = { ...expected, ...change };
      const alteredProof = { ...proof, publicInputs: expectedPublicInputs(alteredExpected) };
      assert.equal(await verifySnapshotProof(alteredProof, alteredExpected), false);
    }
    await assert.rejects(() => verifySnapshotProof(proof, { ...expected, totalMicros: "9999999999" }));
    const damaged = Buffer.from(proof.proof, "base64"); damaged[0] ^= 1;
    assert.equal(await verifySnapshotProof({ ...proof, proof: damaged.toString("base64") }, expected), false);
    const damagedPath = join(dir, "damaged.proof.json");
    writeJsonExclusive(damagedPath, { ...proof, proof: damaged.toString("base64") });
    const rejected = spawnSync(process.execPath, [cli, "verify", "--proof", damagedPath, "--expected", expectedPath], {
      env: cliEnv, windowsHide: true, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stdout, /PROOF_INVALID/);
    const mismatchedPath = join(dir, "mismatched.expected.json");
    writeJsonExclusive(mismatchedPath, { ...expected, totalMicros: "9999999999" });
    const mismatched = spawnSync(process.execPath, [cli, "verify", "--proof", proofPath, "--expected", mismatchedPath], {
      env: cliEnv, windowsHide: true, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(mismatched.status, 1);
    assert.match(mismatched.stderr, /PROOF_INVALID/);
    await assert.rejects(() => proveSnapshot({ ...snapshot, witness: { ...snapshot.witness, buckets: ["0", "0", "0", "0"] } }));
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("demonstrates five separate-process decisions without treating an unavailable verifier as rejection", { timeout: 120_000 }, () => {
  const result = spawnSync(process.execPath, [cli, "demo"], {
    env: {
      ...childEnvironment(),
      ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
    }, windowsHide: true, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  try {
    assert.deepEqual(summary.cases.map(({ accepted }) => accepted), [true, false, false, false, false]);
    assert.ok(summary.cases.every(({ independentProcess }) => independentProcess));
    assert.equal(summary.proofBytes, 8_768);
    assert.ok(summary.nodeMaxRssKiB > 0);
  } finally {
    rmSync(summary.artifacts, { recursive: true, force: true });
  }
});
