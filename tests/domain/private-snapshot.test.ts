import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { BridgeError } from "../../src/lib/domain/money.ts";
import {
  createPrivateSnapshot,
  parsePrivateSnapshot,
  parseExpectedSnapshot,
  publicSnapshot,
  encodeSnapshot,
  snapshotCommitment,
  toNoirInputs,
  expectedPublicInputs,
} from "../../src/lib/domain/private-snapshot.ts";

const ID = "000102030405060708090a0b0c0d0e0f";
const ENVIRONMENT = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const SALT = "07".repeat(32);
const EXPECTED_COMMITMENT = "9cb51db05c1afc4672109b675ef84cc1afcd5ae6f0c07529e023d4a3b62525bc";
const fixture = () => ({
  schema: "mbwb.private.snapshot.v1" as const,
  snapshotId: ID,
  environment: ENVIRONMENT,
  totalMicros: "10000000000",
  commitment: EXPECTED_COMMITMENT,
  witness: { buckets: ["900000", "100000", "0", "0"], remainders: ["0", "0"], salt: SALT },
});

function ledgerFixture() {
  const ledger = syntheticLedger(":memory:");
  onTestFinished(() => ledger.close());
  ledger.requestCode("synthetic@example.com", 1_000);
  const login = ledger.login("synthetic@example.com", "123456", 1_000);
  const accountId = ledger.accountForSession(login.token, 1_000)!;
  return { ledger, accountId };
}

function rejectsSnapshot(action: () => unknown) {
  assert.throws(action, (error: unknown) => error instanceof BridgeError && error.code === "INVALID_PRIVATE_SNAPSHOT");
}

test("encodes exactly the independent 148-byte SHA-256 test vector", () => {
  const snapshot = parsePrivateSnapshot(fixture());
  const bytes = encodeSnapshot(snapshot);
  assert.equal(bytes.length, 148);
  assert.equal(bytes.subarray(0, 24).toString("utf8"), "mbwb.private.snapshot.v1");
  assert.equal(bytes.readBigUInt64BE(72), 10_000_000_000n);
  assert.equal(bytes.readBigUInt64BE(80), 900_000n);
  assert.equal(bytes.readBigUInt64BE(88), 100_000n);
  assert.equal(snapshotCommitment(snapshot), EXPECTED_COMMITMENT);
});

test("captures the real ledger while a transfer is reserved without changing it", async () => {
  const { ledger, accountId } = ledgerFixture();
  await ledger.activateWallet(accountId);
  const state = await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1000" }, "private-snapshot-reserve", 1_000);
  const snapshot = createPrivateSnapshot(state, { snapshotId: ID, salt: SALT });
  assert.deepEqual(snapshot.witness.buckets, ["900000", "100000", "0", "0"]);
  assert.equal(snapshot.totalMicros, "10000000000");
  assert.deepEqual(ledger.state(accountId), state);
  assert.equal(parsePrivateSnapshot(snapshot).commitment, snapshot.commitment);
});

test("preserves both subcent remainders instead of truncating the snapshot", () => {
  const { ledger, accountId } = ledgerFixture();
  ledger.db.prepare("UPDATE accounts SET custodial_cents = 999999, custodial_remainder = 1, wallet_remainder = 9999 WHERE id = ?").run(accountId);
  const snapshot = createPrivateSnapshot(ledger.state(accountId), { snapshotId: ID, salt: SALT });
  assert.deepEqual(snapshot.witness.buckets, ["999999", "0", "0", "0"]);
  assert.deepEqual(snapshot.witness.remainders, ["1", "9999"]);
  assert.equal(snapshot.totalMicros, "10000000000");
});

test("exports only public metadata and binds all 81 Noir public inputs", () => {
  const snapshot = parsePrivateSnapshot(fixture());
  const expected = publicSnapshot(snapshot);
  assert.deepEqual(Object.keys(expected).sort(), ["commitment", "environment", "schema", "snapshotId", "totalMicros"]);
  assert.equal(JSON.stringify(expected).includes("witness"), false);
  assert.equal(JSON.stringify(expected).includes(SALT), false);
  const fields = expectedPublicInputs(expected);
  assert.equal(fields.length, 81);
  assert.equal(fields[0], `0x${"0".repeat(64)}`);
  assert.equal(fields[15], `0x${"0".repeat(63)}f`);
  assert.equal(fields[48], `0x${10_000_000_000n.toString(16).padStart(64, "0")}`);
  assert.equal(fields[49], `0x${"0".repeat(62)}9c`);
  assert.equal(fields[80], `0x${"0".repeat(62)}bc`);
  const noir = toNoirInputs(snapshot);
  assert.deepEqual(noir.buckets, ["900000", "100000", "0", "0"]);
  assert.deepEqual(noir.remainders, ["0", "0"]);
  assert.equal(noir.salt.length, 32);
  assert.equal(noir.salt[0], "7");
});

test("uses fresh salt and snapshot identity without exposing the user", () => {
  const { ledger, accountId } = ledgerFixture();
  const state = ledger.state(accountId);
  const first = createPrivateSnapshot(state);
  const second = createPrivateSnapshot(state);
  assert.notEqual(first.snapshotId, second.snapshotId);
  assert.notEqual(first.witness.salt, second.witness.salt);
  assert.notEqual(first.commitment, second.commitment);
  assert.equal(JSON.stringify(first).includes("synthetic@example.com"), false);
});

test("rejects inconsistent domain state and non-demo source without exporting witness", () => {
  const { ledger, accountId } = ledgerFixture();
  const state = ledger.state(accountId);
  rejectsSnapshot(() => createPrivateSnapshot({ ...state, user: null }));
  rejectsSnapshot(() => createPrivateSnapshot({ ...state, mode: "privy" }));
  rejectsSnapshot(() => createPrivateSnapshot({ ...state, balances: { ...state.balances, custodialAvailable: "9999.99" } }));
  rejectsSnapshot(() => createPrivateSnapshot({ ...state, reconciliation: { ...state.reconciliation, balanced: false } }));
  rejectsSnapshot(() => createPrivateSnapshot({ ...state, network: { ...state.network, chainId: 1 } }));
});

test("rejects malformed, ambiguous, over-range and non-conserved private inputs", () => {
  const valid = fixture();
  for (const value of [null, [], {}, { ...valid, extra: true }, { ...valid, schema: "other" }, { ...valid, snapshotId: "00" }, { ...valid, environment: ENVIRONMENT.toUpperCase() }, { ...valid, totalMicros: "010000000000" }, { ...valid, commitment: "0".repeat(64) }]) {
    rejectsSnapshot(() => parsePrivateSnapshot(value));
  }
  for (const buckets of [["899999", "100000", "0", "0"], ["-1", "1000001", "0", "0"], ["900000.0", "100000", "0", "0"], ["0900000", "100000", "0", "0"], ["900000", "100000", "0"], [900000, "100000", "0", "0"]]) {
    rejectsSnapshot(() => parsePrivateSnapshot({ ...valid, witness: { ...valid.witness, buckets } }));
  }
  rejectsSnapshot(() => parsePrivateSnapshot({ ...valid, witness: { ...valid.witness, remainders: ["10000", "0"] } }));
  rejectsSnapshot(() => parsePrivateSnapshot({ ...valid, witness: { ...valid.witness, salt: "00" } }));
  rejectsSnapshot(() => parsePrivateSnapshot({ ...valid, witness: { ...valid.witness, extra: "discarded" } }));
});

test("requires strict public reference without accepting witness or another domain", () => {
  const expected = publicSnapshot(parsePrivateSnapshot(fixture()));
  assert.deepEqual(parseExpectedSnapshot(expected), expected);
  rejectsSnapshot(() => parseExpectedSnapshot(fixture()));
  rejectsSnapshot(() => parseExpectedSnapshot({ ...expected, totalMicros: "10000000001" }));
  rejectsSnapshot(() => parseExpectedSnapshot({ ...expected, commitment: "0x" + EXPECTED_COMMITMENT }));
});
