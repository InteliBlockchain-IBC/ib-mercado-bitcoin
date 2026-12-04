import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SNAPSHOT_SCHEMA, expectedPublicInputs } from "../../../src/lib/domain/private-snapshot.ts";
import { PRIVATE_PROOF_BYTES, PRIVATE_PROOF_PROTOCOL, PRIVATE_PROOF_SCHEMA, parsePrivateProof } from "../../../src/lib/domain/private-proof.ts";
import { childEnvironment } from "../../../src/lib/server/child-environment.ts";
import { runProofWorker } from "../../../src/lib/server/proof-worker.ts";
import { verifySnapshotProof } from "../lib/proof.mjs";
import { readVerificationKey } from "../lib/artifacts.ts";
import manifest from "../manifest.json" with { type: "json" };

const cli = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));
const expected = {
  schema: SNAPSHOT_SCHEMA,
  snapshotId: "11".repeat(16),
  environment: "22".repeat(32),
  totalMicros: "10000000000",
  commitment: "33".repeat(32),
};

function envelope(fill) {
  return {
    schema: PRIVATE_PROOF_SCHEMA,
    protocol: PRIVATE_PROOF_PROTOCOL,
    circuitDigest: manifest.circuitDigest,
    verificationKeyDigest: manifest.verificationKeyDigest,
    publicInputs: expectedPublicInputs(expected),
    proof: Buffer.alloc(PRIVATE_PROOF_BYTES, fill).toString("base64"),
  };
}

for (const fill of [0x00, 0xff]) {
  const label = fill.toString(16).padStart(2, "0");
  test(`real SDK rejects a valid-length all-${label} proof as false`, { timeout: 120_000 }, async () => {
    assert.equal(await verifySnapshotProof(envelope(fill), expected), false);
  });
  test(`CLI exits 1, not operational 2, for a valid-length all-${label} proof`, { timeout: 120_000 }, () => {
    const directory = mkdtempSync(join(tmpdir(), `mb-snapshot-invalid-${label}-`));
    try {
      writeFileSync(join(directory, "proof.json"), JSON.stringify(envelope(fill)));
      writeFileSync(join(directory, "expected.json"), JSON.stringify(expected));
      const result = spawnSync(process.execPath, [cli, "verify", "--proof", join(directory, "proof.json"), "--expected", join(directory, "expected.json")], {
        env: childEnvironment(), windowsHide: true, encoding: "utf8", timeout: 120_000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /PROOF_INVALID/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  test(`worker returns valid:false for a valid-length all-${label} proof`, { timeout: 120_000 }, async () => {
    const result = await runProofWorker({ operation: "verify", proof: envelope(fill), expected }, new AbortController().signal);
    assert.deepEqual(result, { valid: false });
  });
}

test("unknown verifier failures remain operational instead of becoming a proof verdict", { timeout: 60_000 }, async () => {
  const { checkSnapshotProof } = await import("../lib/proof.mjs");
  const failure = new Error("RUNTIME_UNAVAILABLE");
  const parsed = parsePrivateProof(envelope(0), expected, manifest);
  const api = { async circuitVerify() { throw failure; } };
  await assert.rejects(() => checkSnapshotProof(parsed, readVerificationKey(), api), (error) => error === failure);
});
