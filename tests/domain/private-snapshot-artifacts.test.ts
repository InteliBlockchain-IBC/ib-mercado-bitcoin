import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCircuit, readVerificationKey, validateVerificationKey, TRUST } from "../../experiments/private-ledger-snapshot/lib/artifacts.ts";
import publicKeyFixture from "../fixtures/snapshot-verification-key.json" with { type: "json" };

test("rejects untrusted bytecode and verification keys before a cryptographic backend is invoked", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-proof-artifacts-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const circuit = join(dir, "circuit.json");
  const key = join(dir, "key.bin");
  for (const value of [null, {}, { bytecode: "not-base64", abi: {} }, { bytecode: "AAAA", abi: {} }]) {
    writeFileSync(circuit, JSON.stringify(value));
    assert.throws(() => readCircuit(circuit), /UNTRUSTED_PROOF_ARTIFACT/);
  }
  writeFileSync(key, Buffer.alloc(1888));
  assert.throws(() => readVerificationKey(key), /UNTRUSTED_PROOF_ARTIFACT/);
  assert.throws(() => readVerificationKey(join(dir, "missing")), /UNTRUSTED_PROOF_ARTIFACT/);
  assert.match(TRUST.circuitDigest, /^[0-9a-f]{64}$/);
  assert.match(TRUST.verificationKeyDigest, /^[0-9a-f]{64}$/);
});

test("a generated verification key is subject to the same pinned identity as a loaded key", () => {
  assert.throws(() => validateVerificationKey(new Uint8Array()), /UNTRUSTED_PROOF_ARTIFACT/);
  assert.throws(() => validateVerificationKey(new Uint8Array(1_888)), /UNTRUSTED_PROOF_ARTIFACT/);
});

test("accepts the reproduced public key and returns independently owned bytes", () => {
  const key = Buffer.from(publicKeyFixture.verificationKeyBase64, "base64");
  const validated = validateVerificationKey(key);
  assert.deepEqual(Buffer.from(validated), key);
  assert.notEqual(validated.buffer, key.buffer);
  const dir = mkdtempSync(join(tmpdir(), "mb-proof-valid-key-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "verification-key.bin");
  writeFileSync(path, key);
  assert.deepEqual(readVerificationKey(path), validated);
});
