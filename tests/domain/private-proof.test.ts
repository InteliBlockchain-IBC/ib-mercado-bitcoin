import { test } from "vitest";
import assert from "node:assert/strict";
import { BridgeError } from "../../src/lib/domain/money.ts";
import { expectedPublicInputs } from "../../src/lib/domain/private-snapshot.ts";
import { parsePrivateProof, createPrivateProof } from "../../src/lib/domain/private-proof.ts";

const expected = {
  schema: "mbwb.private.snapshot.v1" as const,
  snapshotId: "000102030405060708090a0b0c0d0e0f",
  environment: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  totalMicros: "10000000000",
  commitment: "9cb51db05c1afc4672109b675ef84cc1afcd5ae6f0c07529e023d4a3b62525bc",
};
const trust = { circuitDigest: "a".repeat(64), verificationKeyDigest: "b".repeat(64) };
const proofBytes = new Uint8Array(8768);
const envelope = () => ({
  schema: "mbwb.private.proof.v1",
  protocol: "ultrahonk-evm-zk",
  ...trust,
  publicInputs: expectedPublicInputs(expected),
  proof: Buffer.from(proofBytes).toString("base64"),
});
function rejects(action: () => unknown) {
  assert.throws(action, (error: unknown) => error instanceof BridgeError && error.code === "INVALID_PRIVATE_PROOF");
}

test("decodes a bounded envelope only after matching the external snapshot and trusted circuit", () => {
  const parsed = parsePrivateProof(envelope(), expected, trust);
  assert.deepEqual(parsed.proof, proofBytes);
  assert.equal(parsed.publicInputs.length, 81);
  // This parser does not assert that the cryptographic proof is valid.
});

test("rejects a server-selected key, circuit, scheme or extra private payload", () => {
  for (const value of [
    { ...envelope(), verificationKeyDigest: "c".repeat(64) },
    { ...envelope(), circuitDigest: "c".repeat(64) },
    { ...envelope(), protocol: "evm-no-zk" },
    { ...envelope(), schema: "other" },
    { ...envelope(), witness: { salt: "private" } },
    { ...envelope(), verificationKey: "server-selected" },
    null, [], {},
  ]) rejects(() => parsePrivateProof(value, expected, trust));
});

test("rejects malformed proof bytes, field encodings and public input count before the backend", () => {
  for (const proof of ["", "%%%", Buffer.alloc(8767).toString("base64"), Buffer.alloc(8769).toString("base64"), envelope().proof + " ", "A".repeat(100_000)]) {
    rejects(() => parsePrivateProof({ ...envelope(), proof }, expected, trust));
  }
  for (const publicInputs of [[], expectedPublicInputs(expected).slice(1), [...expectedPublicInputs(expected), "0"], expectedPublicInputs(expected).map((value, index) => index === 0 ? "0x0" : value)]) {
    rejects(() => parsePrivateProof({ ...envelope(), publicInputs }, expected, trust));
  }
});

test("binds the proof to the evaluator's snapshot, environment, commitment and total", () => {
  for (const index of [0, 16, 48, 49, 80]) {
    const publicInputs = expectedPublicInputs(expected).map((value, i) => i === index ? "0x" + "f".repeat(64) : value);
    rejects(() => parsePrivateProof({ ...envelope(), publicInputs }, expected, trust));
  }
  rejects(() => parsePrivateProof(envelope(), { ...expected, snapshotId: "1".repeat(32) }, trust));
  rejects(() => parsePrivateProof(envelope(), expected, { ...trust, circuitDigest: "not-a-digest" }));
});

test("packages actual backend output without mutating its bytes or accepting mismatched publics", () => {
  const fields = expectedPublicInputs(expected);
  const encoded = createPrivateProof({ proof: proofBytes, publicInputs: fields }, expected, trust);
  assert.deepEqual(parsePrivateProof(encoded, expected, trust).proof, proofBytes);
  assert.deepEqual(Object.keys(encoded).sort(), ["circuitDigest", "proof", "protocol", "publicInputs", "schema", "verificationKeyDigest"]);
  rejects(() => createPrivateProof({ proof: proofBytes, publicInputs: [] }, expected, trust));
  assert.deepEqual(proofBytes, new Uint8Array(8768));
});
