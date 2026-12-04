import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { encodeFunctionData, parseAbi } from "viem";
import { encodeTransferCall, parseSignedUserOperation } from "../../src/lib/chain/index.ts";
import type { ExpectedTransfer, ReceiptReader, UserOperationReceiptLike, VerificationResult } from "../../src/lib/chain/index.ts";
import { Ledger, getLedger } from "../../src/lib/domain/ledger.ts";
import type { BridgeState } from "../../src/lib/domain/contracts.ts";
import { dropStateRevisionTriggers } from "../../src/lib/domain/state-revision.ts";
import { PrivyWalletProvider, createPrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import { registerPrivyFactory, type BroadcastPreflightResult, type PersistedOperation } from "../../src/lib/wallet/wallet-provider.ts";
import * as reservationKeyModule from "../../src/lib/server/reservation-key.ts";
import { register } from "../../src/instrumentation.ts";
import { POST } from "../../src/app/api/[...path]/route.ts";
import { syntheticLedger, syntheticReservationKeys } from "../helpers/synthetic-ledger.ts";

/** Old releases did not have modern revision triggers when these columns were absent. */
function emulateLegacySchema(ledger: Ledger, ddl: string): void {
  dropStateRevisionTriggers(ledger.db);
  ledger.db.exec(ddl);
}

function assertSameStateData(actual: BridgeState, expected: BridgeState): void {
  assert.equal(actual.snapshot?.accountId, expected.snapshot?.accountId);
  assert.ok(BigInt(actual.snapshot!.revision) >= BigInt(expected.snapshot!.revision));
  assert.deepEqual({ ...actual, snapshot: expected.snapshot }, expected);
}

type Hex = `0x${string}`;
const TOKEN = `0x${"11".repeat(20)}` as const;
const OTHER = `0x${"22".repeat(20)}` as const;
const USER = `0x${"33".repeat(20)}` as const;
const OWNER = `0x${"44".repeat(20)}` as const;
const TREASURY = `0x${"55".repeat(20)}` as const;
const TX = `0x${"66".repeat(32)}` as const;
const CANDIDATE = `0x${"77".repeat(32)}` as const;
const FALSE = `0x${"88".repeat(32)}` as const;
const NOW = 1_700_000_000_000;

function rawOperation(token: Hex = TOKEN) {
  return {
    sender: USER, nonce: "0x0", initCode: "0x", signature: "0x1234", paymasterAndData: "0x",
    callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1",
    callData: encodeFunctionData({ abi: parseAbi(["function execute(address target,uint256 value,bytes data)"]), functionName: "execute", args: [token, 0n, encodeTransferCall(TREASURY, 1_000_000n)] }),
  };
}
function receipt(hash: Hex): UserOperationReceiptLike {
  return { userOpHash: FALSE, sender: USER, entryPoint: OWNER, success: true, logs: [], receipt: { transactionHash: hash, blockNumber: 1n } };
}
function httpFixture(ledger: Ledger, session: string, now: number) {
  const globals = globalThis as typeof globalThis & { mbBridgeLedger?: Ledger };
  const previous = globals.mbBridgeLedger;
  globals.mbBridgeLedger = ledger;
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubEnv("ALCHEMY_RPC_URL", "https://primary.example.test/rpc");
  vi.stubEnv("CONFIRMATION_RPC_URL", "https://secondary.example.test/rpc");
  vi.stubEnv("PIMLICO_API_KEY", "synthetic-test-key");
  onTestFinished(() => { globals.mbBridgeLedger = previous; vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  return (id: string, suffix: "rpc" | "submission", body: unknown) => POST(new Request(`http://localhost/api/transfers/${id}/${suffix}`, {
    method: "POST", headers: { origin: "http://localhost", "content-type": "application/json", cookie: `mb_demo_session=${session}` }, body: JSON.stringify(body),
  }));
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "recovery-synthetic-"));
  const path = join(dir, "ledger.sqlite");
  const publicClient = {} as ReceiptReader, confirmationClient = {} as ReceiptReader;
  const verify = vi.fn(async (_readers: unknown, expected: ExpectedTransfer): Promise<VerificationResult> => expected.txHash === TX ? { status: "confirmed", blockNumber: 1n } : { status: "pending" });
  const getReceipt = vi.fn(async (): Promise<UserOperationReceiptLike | null> => null);
  const broadcast = vi.fn(async (_operation: PersistedOperation, _payload: string) => {});
  const preflightBroadcast = vi.fn(async (_operation: PersistedOperation, _payload: string): Promise<BroadcastPreflightResult> => ({ tokenValidated: true }));
  const prepareTransfer = vi.fn(async (_to: Hex, _units: bigint, _token?: Hex): Promise<{ txHash: Hex; signedPayload?: Hex }> => ({ txHash: TX }));
  const initialize = vi.fn(async () => {});
  const provider = (token: Hex = TOKEN) => new PrivyWalletProvider({ token, treasury: { address: TREASURY, prepareTransfer }, publicClient, confirmationClient, userOperations: { getUserOperationReceipt: getReceipt }, initialize, preflightBroadcast, broadcast, verify });
  let ledger = syntheticLedger(path, provider());
  const opened = [ledger];
  onTestFinished(() => { for (const item of opened) { try { item.close(); } catch { /* closed by restart */ } } rmSync(dir, { recursive: true, force: true }); });
  ledger.requestCode("recovery@example.test", NOW);
  const login = ledger.login("recovery@example.test", "123456", NOW);
  const id = ledger.accountForSession(login.token, NOW)!;
  ledger.linkWallet(id, USER, OWNER);
  const reopen = (token: Hex = TOKEN, publicOnly = false, missingKey = false) => {
    ledger.close();
    ledger = new Ledger(path, provider(token), { reservationKeys: missingKey ? { publicKey: null, keyId: null, sign: null } : publicOnly ? { publicKey: syntheticReservationKeys.publicKey, keyId: syntheticReservationKeys.keyId, sign: null } : syntheticReservationKeys });
    opened.push(ledger);
    return ledger;
  };
  const awaiting = async () => {
    await ledger.transfer(id, { direction: "mb_to_wallet", amount: "10" }, "seed-recovery", NOW + 100);
    await ledger.advance(id, NOW + 200);
    return (await ledger.transfer(id, { direction: "wallet_to_mb", amount: "1" }, "return-recovery", NOW + 300)).transactions[0];
  };
  const queued = async () => {
    const tx = await awaiting();
    const signed = parseSignedUserOperation(rawOperation(), tx.signatureRequest);
    ledger.submitUserOperation(id, tx.id, signed.hash, NOW + 400, signed.payload);
    return { tx, signed };
  };
  return { get ledger() { return ledger; }, id, session: login.token, provider, publicClient, confirmationClient, initialize, verify, getReceipt, preflightBroadcast, broadcast, prepareTransfer, reopen, awaiting, queued, path, opened };
}

test.each([false, true])("wrong-provider open rolls back simulated pending state and migration DDL (legacy schema=%s)", async legacySchema => {
  const dir = mkdtempSync(join(tmpdir(), "mode-reopen-synthetic-"));
  const path = join(dir, "ledger.sqlite");
  const opened: Ledger[] = [];
  onTestFinished(() => { for (const ledger of opened) { try { ledger.close(); } catch { /* restarted */ } } rmSync(dir, { recursive: true, force: true }); });
  const first = syntheticLedger(path); opened.push(first);
  first.requestCode("mode-reopen@example.test", NOW);
  const { token } = first.login("mode-reopen@example.test", "123456", NOW);
  const accountId = first.accountForSession(token, NOW)!;
  await first.activateWallet(accountId);
  const before = await first.transfer(accountId, { direction: "mb_to_wallet", amount: "1" }, "mode-reopen-key", NOW + 100);
  if (legacySchema) emulateLegacySchema(first, "DROP TABLE ledger_mode; ALTER TABLE accounts DROP COLUMN owner_address; ALTER TABLE transfers DROP COLUMN token_address;");
  const transfers = first.db.prepare("SELECT * FROM transfers").all();
  const accounts = first.db.prepare("SELECT * FROM accounts").all();
  const schema = first.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
  first.close();
  const privy = new PrivyWalletProvider(() => { throw new Error("Provider configuration must not be loaded during mode validation"); });
  assert.throws(() => new Ledger(path, privy, { reservationKeys: syntheticReservationKeys }), (error: unknown) => error instanceof Error && "code" in error && error.code === "LEDGER_MODE_MISMATCH");
  const persisted = new DatabaseSync(path);
  try {
    assert.deepEqual(persisted.prepare("SELECT * FROM transfers").all(), transfers);
    assert.deepEqual(persisted.prepare("SELECT * FROM accounts").all(), accounts);
    assert.deepEqual(persisted.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all(), schema, "failed mode validation must roll back schema changes too");
  } finally { persisted.close(); }
  const reopened = new Ledger(path, undefined, { reservationKeys: syntheticReservationKeys }); opened.push(reopened);
  assertSameStateData(reopened.state(accountId), before);
  assert.equal(await reopened.reconcileAll(NOW + 3_000), 1);
  assert.equal(reopened.state(accountId).transactions[0].status, "confirmed");
  assert.equal(reopened.state(accountId).balances.walletAvailable, "1.00");
  assert.equal(reopened.state(accountId).balances.custodialReserved, "0.00");
  assert.equal(reopened.state(accountId).reconciliation.balanced, true);
});

test("historical token survives restart through signing, validation, treasury and dual readers", async () => {
  const f = fixture();
  const back = await f.awaiting();
  assert.deepEqual(f.prepareTransfer.mock.calls[0], [USER, 10_000_000n, TOKEN]);
  f.reopen(OTHER);
  const request = f.ledger.state(f.id).transactions.find(t => t.id === back.id)!.signatureRequest!;
  assert.equal(request.token.toLowerCase(), TOKEN);
  assert.throws(() => parseSignedUserOperation(rawOperation(OTHER), request), /UserOperation/i);
  const signed = parseSignedUserOperation(rawOperation(), request);
  f.ledger.submitUserOperation(f.id, back.id, signed.hash, NOW + 400, signed.payload);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(f.verify.mock.calls.at(-1)![1].token, TOKEN);
  assert.deepEqual(f.verify.mock.calls.at(-1)![0], [f.publicClient, f.confirmationClient]);
  assert.equal(f.broadcast.mock.calls[0][0].token, TOKEN);
});

test("signed HTTP submission validates historical token after public-only restart and rejects today's token", async () => {
  const f = fixture(); const tx = await f.awaiting(); f.reopen(OTHER, true);
  const post = httpFixture(f.ledger, f.session, NOW + 400);
  const call = (token: Hex) => ({ jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [rawOperation(token), "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789"] });
  const wrong = await post(tx.id, "rpc", call(OTHER));
  assert.equal((await wrong.json()).error.data.code, "INVALID_USER_OPERATION");
  assert.equal(f.ledger.state(f.id).transactions[0].userOpHash, null);
  const accepted = await post(tx.id, "rpc", call(TOKEN));
  const signed = parseSignedUserOperation(rawOperation(), tx.signatureRequest);
  assert.equal((await accepted.json()).result, signed.hash);
  assert.equal(f.broadcast.mock.calls.length, 0, "HTTP durably queues before worker network effects");
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(f.broadcast.mock.calls[0][0].token, TOKEN);
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
});

test("legacy hash-only binding explicitly refuses same-hash signed HTTP upgrade without resetting unknown budget", async () => {
  const f = fixture(); const tx = await f.awaiting();
  const signed = parseSignedUserOperation(rawOperation(), tx.signatureRequest);
  f.ledger.db.prepare("UPDATE transfers SET simulation_id='legacy-hash-only' WHERE id=?").run(tx.id);
  const post = httpFixture(f.ledger, f.session, NOW + 400);
  const legacy = await post(tx.id, "submission", { userOpHash: signed.hash });
  assert.equal(legacy.status, 200);
  f.ledger.db.prepare("UPDATE transfers SET broadcast_attempts=2 WHERE id=?").run(tx.id);
  const before = f.ledger.db.prepare("SELECT * FROM transfers WHERE id=?").get(tx.id);
  const response = await post(tx.id, "rpc", { jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [rawOperation(), "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789"] });
  const result = await response.json();
  assert.equal(result.error?.data.code, "LEGACY_SUBMISSION_REQUIRES_RECONCILIATION");
  assert.ok(!("result" in result), "a signed payload must not be falsely acknowledged as durably accepted");
  assert.deepEqual(f.ledger.db.prepare("SELECT * FROM transfers WHERE id=?").get(tx.id), before);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "failed", reason: "UserOperation revertida pelo EntryPoint.", failureEvidence: "user_operation" });
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(f.ledger.state(f.id).transactions[0].status, "unknown");
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
  assert.equal(f.broadcast.mock.calls.length, 0);
});

test("same-hash signed HTTP replay preserves known lifetime budget before and after payload cleanup", async () => {
  const f = fixture(); const { tx, signed } = await f.queued();
  await f.ledger.advance(f.id, NOW + 500);
  await f.ledger.advance(f.id, NOW + 4_500);
  const post = httpFixture(f.ledger, f.session, NOW + 5_000);
  const body = { jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [rawOperation(), "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789"] };
  const before = f.ledger.db.prepare("SELECT * FROM transfers WHERE id=?").get(tx.id);
  assert.equal((await (await post(tx.id, "rpc", body)).json()).result, signed.hash);
  assert.deepEqual(f.ledger.db.prepare("SELECT * FROM transfers WHERE id=?").get(tx.id), before);
  await f.ledger.advance(f.id, NOW + 8_500);
  const capped = f.ledger.db.prepare("SELECT * FROM transfers WHERE id=?").get(tx.id)!;
  assert.equal(Number(capped.broadcast_attempts), 3);
  assert.equal(capped.signed_payload, null);
  assert.equal((await (await post(tx.id, "rpc", body)).json()).result, signed.hash);
  assert.deepEqual(f.ledger.db.prepare("SELECT * FROM transfers WHERE id=?").get(tx.id), capped);
  await f.ledger.advance(f.id, NOW + 2_000_000);
  assert.equal(f.broadcast.mock.calls.length, 3);
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
});

test("indeterminate historical token refuses even signed HTTP replays without releasing its reservation", async () => {
  const f = fixture(); const { tx, signed } = await f.queued();
  f.ledger.db.prepare("DELETE FROM reservation_evidence WHERE transfer_id=?").run(tx.id);
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN token_address"); f.reopen(OTHER, true);
  const post = httpFixture(f.ledger, f.session, NOW + 500);
  const response = await post(tx.id, "rpc", { jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [rawOperation(), "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789"] });
  assert.equal((await response.json()).error.data.code, "HISTORICAL_TOKEN_UNKNOWN");
  assert.equal(f.ledger.state(f.id).transactions[0].userOpHash, signed.hash);
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
  assert.equal(f.broadcast.mock.calls.length, 0);
});

test.each(["missing", "tampered", "mismatch", "issuer"] as const)("legacy token recovery rejects unauthenticated capture (%s), including public-only restart", async kind => {
  const f = fixture(); const { tx } = await f.queued();
  if (kind === "missing") f.ledger.db.prepare("DELETE FROM reservation_evidence WHERE transfer_id=?").run(tx.id);
  if (kind === "tampered") f.ledger.db.prepare("UPDATE reservation_evidence SET capture=replace(capture,?,?) WHERE transfer_id=?").run(TOKEN, OTHER, tx.id);
  if (kind === "mismatch") f.ledger.db.prepare("UPDATE transfers SET to_address=? WHERE id=?").run(OTHER, tx.id);
  if (kind === "issuer") f.ledger.db.prepare("UPDATE reservation_issuer SET key_id=?").run("0".repeat(64));
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN token_address");
  f.reopen(OTHER, true);
  const calls = f.verify.mock.calls.length;
  await f.ledger.advance(f.id, NOW + 2_000_000);
  const state = f.ledger.state(f.id), current = state.transactions.find(t => t.id === tx.id)!;
  assert.equal(current.status, "unknown"); assert.match(current.failureReason!, /conciliação manual/i);
  assert.equal(current.signatureRequest, null); assert.equal(current.settledAt, null);
  assert.equal(f.broadcast.mock.calls.length, 0); assert.equal(f.verify.mock.calls.length, calls);
  assert.equal(state.balances.walletReserved, "1.00");
  assert.equal((await f.ledger.transfer(f.id, { direction: "wallet_to_mb", amount: "1" }, "return-recovery", NOW + 2_000_001)).balances.walletReserved, "1.00");
});

test("migration recovers token from trusted matching capture with public key only; certificate matching pins it", async () => {
  const f = fixture(); const { tx } = await f.queued();
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN token_address"); f.reopen(OTHER, true);
  assert.equal(f.ledger.db.prepare("SELECT token_address FROM transfers WHERE id=?").get(tx.id)!.token_address, TOKEN);
  assert.equal(f.ledger.reservations.read(f.id, tx.id)!.capture.context[7], TOKEN);
  f.ledger.db.prepare("UPDATE transfers SET token_address=? WHERE id=?").run(OTHER, tx.id);
  assert.throws(() => f.ledger.reservations.read(f.id, tx.id), /captura/i);
});

test.each(["absent", "error"] as const)("migrated local candidate verifies without bundler history (%s) and stays private", async mode => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET tx_hash=? WHERE id=?").run(CANDIDATE, tx.id); f.reopen();
  if (mode === "error") f.getReceipt.mockRejectedValue(new Error(`bundler unavailable ${CANDIDATE}`));
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(f.ledger.state(f.id).transactions[0].txHash, null);
  assert.ok(!JSON.stringify(f.ledger.state(f.id)).includes(CANDIDATE));
  assert.equal(f.verify.mock.calls.at(-1)![1].txHash, CANDIDATE);
  f.reopen(); f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!.txHash, CANDIDATE);
});

test("false candidate can be replaced; incoherent verifier evidence never settles or leaks", async () => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET tx_hash=? WHERE id=?").run(FALSE, tx.id); f.reopen();
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockImplementation(async (_r, e) => e.txHash === TX ? { status: "confirmed", blockNumber: 1n } : { status: "failed", reason: `unrelated ${e.txHash}`, failureEvidence: "transaction" });
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(f.ledger.db.prepare("SELECT candidate_tx_hash FROM transfers WHERE id=?").get(tx.id)!.candidate_tx_hash, CANDIDATE);
  assert.ok(!JSON.stringify(f.ledger.state(f.id)).includes(CANDIDATE));
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
  f.reopen(); f.getReceipt.mockResolvedValue(null); f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!.txHash, CANDIDATE);
});

test.each(["absent", "unavailable"] as const)("ACK without receipt (%s) preserves lifetime budget across restarts without blocking sends", async receiptState => {
  const f = fixture(); const { tx, signed } = await f.queued();
  if (receiptState === "unavailable") f.getReceipt.mockRejectedValue(new Error("receipt unavailable"));
  for (const [index, offset] of [500, 4_500, 8_500].entries()) {
    await f.ledger.advance(f.id, NOW + offset);
    const row = f.ledger.db.prepare("SELECT broadcast_attempts,signed_payload FROM transfers WHERE id=?").get(tx.id)!;
    assert.equal(Number(row.broadcast_attempts), index + 1);
    assert.equal(row.signed_payload, index === 2 ? null : signed.payload);
    f.reopen();
  }
  assert.equal(f.broadcast.mock.calls.length, 3);
  await f.ledger.advance(f.id, NOW + 2_000_000);
  assert.equal(f.broadcast.mock.calls.length, 3);
  assert.equal(f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!.status, "unknown");
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
});

test.each(["missing", "invalid", "invalid_known", "over_cap_known", "valid_without_provenance"] as const)("legacy counter %s never gains inferred retries", async kind => {
  const f = fixture(); const { tx, signed } = await f.queued();
  if (kind !== "invalid_known" && kind !== "over_cap_known") f.ledger.db.exec("ALTER TABLE transfers DROP COLUMN broadcast_budget_known");
  if (kind === "missing") f.ledger.db.exec("ALTER TABLE transfers DROP COLUMN broadcast_attempts");
  if (kind === "invalid" || kind === "invalid_known") f.ledger.db.prepare("UPDATE transfers SET broadcast_attempts=? WHERE id=?").run("invalid", tx.id);
  if (kind === "over_cap_known") f.ledger.db.prepare("UPDATE transfers SET broadcast_attempts=4 WHERE id=?").run(tx.id);
  f.reopen(); await f.ledger.advance(f.id, NOW + 500);
  const row = f.ledger.db.prepare("SELECT broadcast_budget_known,signed_payload FROM transfers WHERE id=?").get(tx.id)!;
  assert.equal(Number(row.broadcast_budget_known), 0); assert.equal(row.signed_payload, signed.payload);
  assert.equal(f.broadcast.mock.calls.length, 0); assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE)); f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!.status, "confirmed");
});

test("two SQLite instances and restart claim at most one broadcast per interval before external call", async () => {
  const f = fixture(); const { tx } = await f.queued();
  const other = new Ledger(f.path, f.provider(), { reservationKeys: syntheticReservationKeys }); f.opened.push(other);
  const { promise, resolve: release } = Promise.withResolvers<void>();
  f.broadcast.mockImplementationOnce(() => promise);
  const first = f.ledger.reconcileAll(NOW + 500);
  await vi.waitUntil(() => f.broadcast.mock.calls.length === 1, { interval: 1, timeout: 1_000 });
  assert.equal(Number(other.db.prepare("SELECT broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!.broadcast_attempts), 1);
  await other.advance(f.id, NOW + 500);
  f.reopen();
  await f.ledger.advance(f.id, NOW + 500);
  release(); await first;
  assert.equal(f.broadcast.mock.calls.length, 1);
  await Promise.all([f.ledger.advance(f.id, NOW + 4_500), other.advance(f.id, NOW + 4_500), f.ledger.reconcileAll(NOW + 4_500)]);
  assert.equal(f.broadcast.mock.calls.length, 2);
  assert.equal(Number(f.ledger.db.prepare("SELECT broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!.broadcast_attempts), 2);
});

test.each([false, true])("all unresolved candidates survive replacement, schema rebuild and lost bundler history (reverse=%s)", async reverse => {
  const f = fixture(); const { tx } = await f.queued();
  const first = reverse ? FALSE : CANDIDATE, second = reverse ? CANDIDATE : FALSE;
  f.ledger.db.prepare("UPDATE transfers SET tx_hash=? WHERE id=?").run(first, tx.id);
  f.reopen();
  f.getReceipt.mockResolvedValue(receipt(second));
  await f.ledger.advance(f.id, NOW + 500);
  f.getReceipt.mockResolvedValue(receipt(OTHER.padEnd(66, "0") as Hex));
  await f.ledger.advance(f.id, NOW + 4_500);
  const privateState = JSON.stringify(f.ledger.state(f.id));
  assert.ok(!privateState.includes(first) && !privateState.includes(second));
  assert.ok(!privateState.includes("candidateTxHistory"));
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN token_address");
  f.reopen(OTHER, true);
  f.getReceipt.mockRejectedValue(new Error("history dropped"));
  f.verify.mockImplementation(async (_readers, expected) => expected.txHash === CANDIDATE
    ? { status: "confirmed", blockNumber: 1n } : { status: "pending" });
  const settled = await f.ledger.advance(f.id, NOW + 8_500);
  assert.equal(settled.transactions.find(t => t.id === tx.id)!.txHash, CANDIDATE);
  assert.equal(settled.balances.walletReserved, "0.00");
  assert.equal(settled.balances.custodialAvailable, "9991.00");
  assert.equal(settled.reconciliation.balanced, true);
});

test("readonly preflight failure retains zero-send budget and bytes across restart, then sends and settles", async () => {
  const f = fixture(); const { tx, signed } = await f.queued();
  f.preflightBroadcast.mockRejectedValue(new Error("primary token check unavailable"));
  for (const offset of [500, 4_500, 8_500, 12_500]) {
    await f.ledger.advance(f.id, NOW + offset);
    const row = f.ledger.db.prepare("SELECT broadcast_attempts,signed_payload FROM transfers WHERE id=?").get(tx.id)!;
    assert.equal(Number(row.broadcast_attempts), 0);
    assert.equal(f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!.broadcastState, "queued");
    assert.equal(row.signed_payload, signed.payload);
    assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
    f.reopen();
  }
  assert.equal(f.broadcast.mock.calls.length, 0);
  f.preflightBroadcast.mockResolvedValue({ tokenValidated: true });
  await f.ledger.advance(f.id, NOW + 16_500);
  assert.equal(f.broadcast.mock.calls.length, 1);
  assert.equal(Number(f.ledger.db.prepare("SELECT broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!.broadcast_attempts), 1);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  const settled = await f.ledger.advance(f.id, NOW + 20_500);
  assert.equal(settled.transactions.find(t => t.id === tx.id)!.status, "confirmed");
  assert.equal(settled.balances.walletReserved, "0.00");
});

test("successful preflight without corroboration cannot claim an unvalidated AA broadcast", async () => {
  const f = fixture(); const { tx, signed } = await f.queued();
  f.preflightBroadcast.mockResolvedValue();
  for (const offset of [500, 4_500]) {
    await f.ledger.advance(f.id, NOW + offset);
    const row = f.ledger.db.prepare("SELECT token_contract_validated,broadcast_attempts,signed_payload,created_at,submitted_at FROM transfers WHERE id=?").get(tx.id)!;
    assert.equal(Number(row.token_contract_validated), 0);
    assert.equal(Number(row.broadcast_attempts), 0);
    assert.equal(row.signed_payload, signed.payload);
    assert.equal(Number(row.created_at), NOW + 300);
    assert.equal(Number(row.submitted_at), NOW + 400);
    assert.equal(f.broadcast.mock.calls.length, 0);
    f.reopen();
  }
  f.preflightBroadcast.mockResolvedValue({ tokenValidated: true });
  await f.ledger.advance(f.id, NOW + 8_500);
  assert.equal(f.broadcast.mock.calls.length, 1);
  const row = f.ledger.db.prepare("SELECT token_contract_validated,broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!;
  assert.equal(Number(row.token_contract_validated), 2);
  assert.equal(Number(row.broadcast_attempts), 1);
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
});

test.each(["signing", "queued", "treasury"] as const)("restoring authenticated issuer resumes %s through settlement with original clocks and budget", async phase => {
  const f = fixture();
  let tx;
  if (phase === "treasury") {
    f.prepareTransfer.mockResolvedValue({ txHash: TX, signedPayload: "0x1234" });
    f.verify.mockResolvedValue({ status: "pending" });
    tx = (await f.ledger.transfer(f.id, { direction: "mb_to_wallet", amount: "10" }, "retained-treasury", NOW + 100)).transactions[0];
  } else if (phase === "queued") {
    tx = (await f.queued()).tx;
    await f.ledger.advance(f.id, NOW + 500);
  } else tx = await f.awaiting();
  const before = f.ledger.db.prepare("SELECT created_at,submitted_at,broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!;
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN token_address");
  f.reopen(OTHER, false, true);
  await f.ledger.advance(f.id, NOW + 5_000);
  const blocked = f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!;
  assert.equal(blocked.status, "unknown");
  assert.equal(blocked.signatureRequest, null);
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN broadcast_state");
  const sends = f.broadcast.mock.calls.length;
  f.reopen(OTHER, true);
  const restored = f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!;
  const after = f.ledger.db.prepare("SELECT created_at,submitted_at,broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!;
  assert.deepEqual(after, before);
  if (phase === "signing") {
    assert.equal(restored.status, "awaiting_user_signature");
    assert.equal(restored.signatureRequest!.token.toLowerCase(), TOKEN);
    const signed = parseSignedUserOperation(rawOperation(), restored.signatureRequest);
    f.ledger.submitUserOperation(f.id, tx.id, signed.hash, NOW + 6_000, signed.payload);
    await f.ledger.advance(f.id, NOW + 6_001);
    assert.equal(f.broadcast.mock.calls.length, sends + 1);
  }
  if (phase === "treasury") {
    await f.ledger.advance(f.id, NOW + 6_001);
    assert.equal(f.broadcast.mock.calls.at(-1)![1], "0x1234");
    assert.equal(f.broadcast.mock.calls.at(-1)![0].token, TOKEN);
  } else f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  const settled = await f.ledger.advance(f.id, NOW + 10_001);
  assert.equal(settled.transactions.find(t => t.id === tx.id)!.status, "confirmed");
  assert.equal(settled.balances.walletReserved, "0.00");
  assert.equal(settled.balances.custodialReserved, "0.00");
  assert.equal(settled.reconciliation.balanced, true);
  if (phase === "treasury") {
    f.reopen();
    f.prepareTransfer.mockResolvedValueOnce({ txHash: FALSE });
    await f.ledger.transfer(f.id, { direction: "mb_to_wallet", amount: "1" }, "next-treasury", NOW + 11_001);
    assert.equal(f.prepareTransfer.mock.calls.length, 2, "retained payload no longer blocks later treasury work");
  }
});

test.each([false, true])("key restoration preserves unsigned expiry and legacy ambiguity (legacy=%s)", async legacy => {
  const f = fixture(); const tx = await f.awaiting();
  if (legacy) f.ledger.db.prepare("UPDATE transfers SET simulation_id='legacy-ambiguous' WHERE id=?").run(tx.id);
  emulateLegacySchema(f.ledger, "ALTER TABLE transfers DROP COLUMN token_address");
  f.reopen(OTHER, false, true);
  f.reopen(OTHER, true);
  const state = await f.ledger.advance(f.id, NOW + 700_000);
  assert.equal(state.transactions.find(t => t.id === tx.id)!.status, legacy ? "unknown" : "failed");
  assert.equal(state.balances.walletReserved, legacy ? "1.00" : "0.00");
  assert.equal(f.broadcast.mock.calls.length, 0);
});

test("broadcast provenance distinguishes queued, attempted, ACK-only and independently observed without resetting cap", async () => {
  const f = fixture(); const { tx } = await f.queued();
  const state = () => f.ledger.state(f.id).transactions.find(t => t.id === tx.id)!;
  assert.equal(state().broadcastState, "queued");
  f.broadcast.mockRejectedValueOnce(new Error("send interrupted after claim"));
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(state().broadcastState, "attempted");
  await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(state().broadcastState, "acknowledged");
  await f.ledger.advance(f.id, NOW + 8_500);
  assert.equal(state().broadcastState, "acknowledged");
  assert.equal(state().status, "unknown");
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
  assert.equal(Number(f.ledger.db.prepare("SELECT broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!.broadcast_attempts), 3);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  await f.ledger.advance(f.id, NOW + 2_000_000);
  assert.equal(state().broadcastState, "observed");
  assert.equal(state().status, "confirmed");
  assert.equal(f.broadcast.mock.calls.length, 3);
});

test("migration retains an older private tx locator when a newer current hint already exists", async () => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET tx_hash=?,candidate_tx_hash=? WHERE id=?").run(CANDIDATE, FALSE, tx.id);
  f.reopen();
  f.getReceipt.mockResolvedValue(null);
  f.verify.mockImplementation(async (_readers, expected) => expected.txHash === CANDIDATE
    ? { status: "confirmed", blockNumber: 1n } : { status: "pending" });
  const state = await f.ledger.advance(f.id, NOW + 500);
  assert.equal(state.transactions.find(t => t.id === tx.id)!.txHash, CANDIDATE);
  assert.equal(state.balances.walletReserved, "0.00");
  assert.equal(state.reconciliation.balanced, true);
});

test("lazy Privy dependency failure occurs before claim and recovers without consuming attempts", async () => {
  const f = fixture(); const { tx, signed } = await f.queued();
  const unavailable = new Ledger(f.path, new PrivyWalletProvider(() => { throw new Error("configuration unavailable"); }), { reservationKeys: syntheticReservationKeys });
  f.opened.push(unavailable);
  await unavailable.advance(f.id, NOW + 500);
  const held = unavailable.db.prepare("SELECT broadcast_attempts,signed_payload FROM transfers WHERE id=?").get(tx.id)!;
  assert.equal(Number(held.broadcast_attempts), 0);
  assert.equal(held.signed_payload, signed.payload);
  assert.equal(unavailable.state(f.id).balances.walletReserved, "1.00");
  assert.equal(f.broadcast.mock.calls.length, 0);
  await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(f.broadcast.mock.calls.length, 1);
  assert.equal(Number(f.ledger.db.prepare("SELECT broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!.broadcast_attempts), 1);
});

test.each(["primary", "secondary"] as const)("discovery survives %s outage after restart and lost bundler history", async reader => {
  const f = fixture(); const { tx } = await f.queued();
  f.reopen();
  f.initialize.mockRejectedValue(new Error(`${reader} unavailable`));
  f.verify.mockRejectedValue(new Error(`${reader} unavailable`));
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  await f.ledger.advance(f.id, NOW + 500);
  assert.equal(f.ledger.db.prepare("SELECT candidate_tx_hash FROM transfers WHERE id=?").get(tx.id)!.candidate_tx_hash, CANDIDATE);
  assert.ok(!JSON.stringify(f.ledger.state(f.id)).includes(CANDIDATE));
  assert.equal(f.ledger.state(f.id).balances.walletReserved, "1.00");
  assert.equal(f.broadcast.mock.calls.length, 1, "an eligible send is independent of reader availability");
  f.reopen();
  f.getReceipt.mockRejectedValue(new Error("bundler history lost"));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  const state = await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(state.transactions.find(t => t.id === tx.id)!.txHash, CANDIDATE);
  assert.equal(state.balances.walletReserved, "0.00");
});

test("restart during new-candidate verification retains discovered and replaced locators", async () => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET candidate_tx_hash=? WHERE id=?").run(FALSE, tx.id);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  const entered = Promise.withResolvers<void>(), verification = Promise.withResolvers<VerificationResult>();
  f.verify.mockImplementation(async (_readers, expected) => {
    if (expected.txHash === FALSE) return { status: "pending" };
    entered.resolve();
    return verification.promise;
  });
  const advancing = f.ledger.reconcileAll(NOW + 500);
  await entered.promise;
  const persisted = f.ledger.db.prepare("SELECT candidate_tx_hash FROM transfers WHERE id=?").get(tx.id)!;
  const history = f.ledger.db.prepare("SELECT tx_hash FROM transfer_candidates WHERE transfer_id=?").all(tx.id).map(row => row.tx_hash);
  f.reopen();
  f.getReceipt.mockRejectedValue(new Error("bundler history lost"));
  f.verify.mockImplementation(async (_readers, expected) => expected.txHash === CANDIDATE
    ? { status: "confirmed", blockNumber: 1n } : { status: "pending" });
  verification.resolve({ status: "pending" });
  await advancing;
  assert.equal(persisted.candidate_tx_hash, CANDIDATE, "capture must precede verification of the new candidate, not its eventual return");
  assert.deepEqual(history, [FALSE]);
  const state = await f.ledger.advance(f.id, NOW + 500);
  assert.equal(state.transactions.find(t => t.id === tx.id)!.txHash, CANDIDATE);
  assert.equal(state.balances.walletReserved, "0.00");
});

const predecessorPhases = ["queued", "hash-only", "treasury", "unsigned", "processing"] as const;
test.each(predecessorPhases.flatMap(phase => [false, true].map(sentinelBackup => ({ phase, sentinelBackup }))))(
  "predecessor blocked $phase recovers only attributable work (sentinel backup=$sentinelBackup)", async ({ phase, sentinelBackup }) => {
  const f = fixture();
  const tx = phase === "treasury"
    ? (await f.ledger.transfer(f.id, { direction: "mb_to_wallet", amount: "10" }, "predecessor-treasury", NOW + 100)).transactions[0]
    : phase === "queued" || phase === "hash-only" ? (await f.queued()).tx : await f.awaiting();
  if (phase === "queued") await f.ledger.advance(f.id, NOW + 500);
  if (phase === "hash-only") f.ledger.db.prepare("UPDATE transfers SET simulation_id='legacy-hash',signed_payload=NULL,broadcast_budget_known=0 WHERE id=?").run(tx.id);
  if (phase === "processing") f.ledger.db.prepare("UPDATE transfers SET status='processing' WHERE id=?").run(tx.id);
  const before = f.ledger.db.prepare("SELECT created_at,submitted_at,broadcast_attempts,broadcast_budget_known FROM transfers WHERE id=?").get(tx.id)!;
  f.ledger.db.prepare("UPDATE transfers SET token_address=NULL,status='unknown',settles_at=8640000000000000,failure_reason='Contrato histórico indeterminado. A reserva exige conciliação manual.' WHERE id=?").run(tx.id);
  f.ledger.db.prepare("DELETE FROM transfer_token_recovery WHERE transfer_id=?").run(tx.id);
  if (sentinelBackup) {
    f.ledger.db.prepare("INSERT INTO transfer_token_recovery(transfer_id,status,settles_at,failure_reason) VALUES(?,?,?,?)")
      .run(tx.id, "unknown", 8640000000000000, "Contrato histórico indeterminado. A reserva exige conciliação manual.");
  }
  f.reopen(OTHER, true);
  assert.deepEqual(f.ledger.db.prepare("SELECT created_at,submitted_at,broadcast_attempts,broadcast_budget_known FROM transfers WHERE id=?").get(tx.id), before);
  assert.equal(f.ledger.db.prepare("SELECT token_address FROM transfers WHERE id=?").get(tx.id)!.token_address, TOKEN);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  const sends = f.broadcast.mock.calls.length;
  const state = await f.ledger.advance(f.id, NOW + 4_500);
  const current = state.transactions.find(t => t.id === tx.id)!;
  const attributable = phase === "queued" || phase === "hash-only" || phase === "treasury";
  assert.equal(current.status, attributable ? "confirmed" : "unknown");
  assert.equal(current.settledAt !== null, attributable);
  assert.equal(current.signatureRequest, null);
  assert.equal(f.broadcast.mock.calls.length, sends);
  assert.equal(state.balances.walletReserved, attributable ? "0.00" : "1.00");
  assert.equal(state.balances.custodialReserved, "0.00");
  assert.equal(state.reconciliation.balanced, true);
});

test("attributed predecessor phase stays recoverable through an intermediate restart without its verification key", async () => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET token_address=NULL,status='unknown',settles_at=8640000000000000,failure_reason=? WHERE id=?").run("Contrato histórico indeterminado. A reserva exige conciliação manual.", tx.id);
  f.ledger.db.prepare("DELETE FROM transfer_token_recovery WHERE transfer_id=?").run(tx.id);
  f.reopen(OTHER, false, true);
  f.reopen(OTHER, true);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  const state = await f.ledger.advance(f.id, NOW + 500);
  assert.equal(state.transactions.find(t => t.id === tx.id)!.status, "confirmed");
  assert.equal(state.balances.walletReserved, "0.00");
  assert.equal(state.reconciliation.balanced, true);
});

test.each((["mb_to_wallet", "wallet_to_mb"] as const).flatMap(direction =>
  (["confirmed", "failed"] as const).flatMap(outcome => [false, true].map(markerBackup => ({ direction, outcome, markerBackup }))),
))("already recovered predecessor $direction reaches $outcome (marker backup=$markerBackup)", async ({ direction, outcome, markerBackup }) => {
  const f = fixture();
  const tx = direction === "wallet_to_mb"
    ? (await f.queued()).tx
    : (await f.ledger.transfer(f.id, { direction, amount: "1" }, "tokenized-predecessor", NOW + 100)).transactions[0];
  if (direction === "wallet_to_mb") await f.ledger.advance(f.id, NOW + 500);
  const clocks = "created_at,submitted_at,broadcast_attempts,broadcast_budget_known,signed_payload,user_op_hash,tx_hash,token_address,token_contract_validated,broadcast_state";
  const before = f.ledger.db.prepare(`SELECT ${clocks} FROM transfers WHERE id=?`).get(tx.id)!;
  const reason = "Contrato histórico indeterminado. A reserva exige conciliação manual.";
  f.ledger.db.prepare("UPDATE transfers SET status='unknown',settles_at=8640000000000000,failure_reason=? WHERE id=?").run(reason, tx.id);
  if (markerBackup) f.ledger.db.prepare("INSERT INTO transfer_token_recovery VALUES(?,?,?,?)").run(tx.id, "unknown", 8640000000000000, reason);
  const sends = f.broadcast.mock.calls.length;
  for (let restart = 0; restart < 3; restart++) {
    f.reopen(OTHER, true);
    assert.deepEqual(f.ledger.db.prepare(`SELECT ${clocks} FROM transfers WHERE id=?`).get(tx.id), before);
    assert.equal(f.ledger.db.prepare("SELECT settles_at FROM transfers WHERE id=?").get(tx.id)!.settles_at, before.submitted_at);
    assert.equal(f.ledger.db.prepare("SELECT 1 FROM transfer_token_recovery WHERE transfer_id=?").get(tx.id), undefined);
  }
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue(outcome === "confirmed"
    ? { status: "confirmed", blockNumber: 1n }
    : { status: "failed", reason: "Attributable synthetic failure", failureEvidence: direction === "wallet_to_mb" ? "user_operation" : "transaction" });
  const state = await f.ledger.advance(f.id, NOW + 4_500);
  const current = state.transactions.find(item => item.id === tx.id)!;
  assert.equal(current.status, outcome);
  assert.equal(current.settledAt, new Date(NOW + 4_500).toISOString());
  assert.equal(f.broadcast.mock.calls.length, sends, "terminal evidence must settle without another dispatch");
  assert.equal(state.balances.custodialReserved, "0.00");
  assert.equal(state.balances.walletReserved, "0.00");
  assert.equal(state.balances.custodialAvailable, direction === "mb_to_wallet" ? outcome === "confirmed" ? "9999.00" : "10000.00" : outcome === "confirmed" ? "9991.00" : "9990.00");
  assert.equal(state.balances.walletAvailable, direction === "mb_to_wallet" ? outcome === "confirmed" ? "1.00" : "0.00" : outcome === "confirmed" ? "9.00" : "10.00");
  assert.equal(state.reconciliation.balanced, true);
  f.reopen(OTHER, true);
  assert.deepEqual(await f.ledger.advance(f.id, NOW + 8_500), state, "a final restart must not settle twice");
});

test.each([false, true].flatMap(tokenMissing => [false, true].map(markerBackup => ({ tokenMissing, markerBackup }))))(
  "legacy failure stays a manual hold (token missing=$tokenMissing, stale marker=$markerBackup)", async ({ tokenMissing, markerBackup }) => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET simulation_id='legacy-hash',signed_payload=NULL,broadcast_budget_known=0 WHERE id=?").run(tx.id);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "failed", reason: "Legacy failure", failureEvidence: "user_operation" });
  await f.ledger.advance(f.id, NOW + 500);
  if (tokenMissing) f.ledger.db.prepare("UPDATE transfers SET token_address=NULL WHERE id=?").run(tx.id);
  if (markerBackup) f.ledger.db.prepare("INSERT INTO transfer_token_recovery VALUES(?,?,?,?)")
    .run(tx.id, "unknown", 8640000000000000, "Contrato histórico indeterminado. A reserva exige conciliação manual.");
  const held = f.ledger.state(f.id);
  const before = f.ledger.db.prepare("SELECT created_at,submitted_at,settles_at,broadcast_attempts,broadcast_budget_known,signed_payload FROM transfers WHERE id=?").get(tx.id);
  if (tokenMissing) f.reopen(OTHER, false, true);
  const reads = f.verify.mock.calls.length;
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  for (let restart = 0; restart < 3; restart++) {
    f.reopen(OTHER, true);
    assertSameStateData(await f.ledger.advance(f.id, NOW + 1_000_000 + restart), held);
    assert.deepEqual(f.ledger.db.prepare("SELECT created_at,submitted_at,settles_at,broadcast_attempts,broadcast_budget_known,signed_payload FROM transfers WHERE id=?").get(tx.id), before);
  }
  assert.equal(f.verify.mock.calls.length, reads);
  assert.equal(f.broadcast.mock.calls.length, 0);
  assert.equal(held.balances.walletReserved, "1.00");
});

test.each([null, "Reserva retida para conciliação manual."].flatMap(reason => [false, true].map(markerBackup => ({ reason, markerBackup }))))(
  "ambiguous tokenized manual sentinel stays held (reason=$reason, stale marker=$markerBackup)", async ({ reason, markerBackup }) => {
  const f = fixture(); const { tx } = await f.queued();
  f.ledger.db.prepare("UPDATE transfers SET status='unknown',settles_at=8640000000000000,failure_reason=? WHERE id=?").run(reason, tx.id);
  if (markerBackup) f.ledger.db.prepare("INSERT INTO transfer_token_recovery VALUES(?,?,?,?)")
    .run(tx.id, "unknown", 8640000000000000, "Contrato histórico indeterminado. A reserva exige conciliação manual.");
  const before = f.ledger.state(f.id);
  const reads = f.verify.mock.calls.length;
  for (let restart = 0; restart < 3; restart++) {
    f.reopen(OTHER, true);
    assert.deepEqual(await f.ledger.advance(f.id, NOW + 1_000_000 + restart), before);
  }
  assert.equal(f.verify.mock.calls.length, reads);
  assert.equal(f.broadcast.mock.calls.length, 0);
  assert.equal(before.balances.walletReserved, "1.00");
});

test.each(["primary", "secondary"])("actual Next startup preserves discovery during %s health outage", async reader => {
  const f = fixture(); const { tx } = await f.queued();
  const globals = globalThis as typeof globalThis & { mbBridgeLedger?: Ledger };
  const previous = globals.mbBridgeLedger;
  const hint = Promise.withResolvers<UserOperationReceiptLike | null>();
  onTestFinished(() => {
    hint.resolve(null);
    globals.mbBridgeLedger = previous;
    registerPrivyFactory(() => createPrivyWalletProvider());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  f.ledger.close();
  delete globals.mbBridgeLedger;
  registerPrivyFactory(() => f.provider());
  vi.spyOn(reservationKeyModule, "loadReservationKeys").mockReturnValue(syntheticReservationKeys);
  vi.spyOn(Date, "now").mockReturnValue(NOW + 500);
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("WALLET_PROVIDER", "privy");
  vi.stubEnv("MB_DATABASE_PATH", f.path);
  vi.stubEnv("POC_RECONCILE_INTERVAL_MS", "60000");
  f.initialize.mockClear().mockRejectedValue(new Error(`${reader} health unavailable`));
  f.verify.mockRejectedValue(new Error(`${reader} evidence unavailable`));
  f.preflightBroadcast.mockRejectedValue(new Error("unvalidated contract read unavailable"));
  f.getReceipt.mockReturnValueOnce(hint.promise);

  try { await register(); }
  finally { if (globals.mbBridgeLedger && globals.mbBridgeLedger !== previous) f.opened.push(globals.mbBridgeLedger); }
  const booted = getLedger();
  await vi.waitFor(() => assert.equal(f.getReceipt.mock.calls.length, 1));
  hint.resolve(receipt(TX));
  await vi.waitFor(() => assert.equal(
    booted.db.prepare("SELECT candidate_tx_hash FROM transfers WHERE id=?").get(tx.id)!.candidate_tx_hash, TX,
  ));
  const held = booted.state(f.id);
  assert.equal(held.transactions.find(item => item.id === tx.id)!.txHash, null);
  assert.equal(held.balances.walletReserved, "1.00");
  assert.equal(f.broadcast.mock.calls.length, 0);
  assert.equal(f.initialize.mock.calls.length, 0, "startup must not await admission health");

  booted.close(); delete globals.mbBridgeLedger;
  vi.mocked(Date.now).mockReturnValue(NOW + 1_000_000);
  f.getReceipt.mockRejectedValue(new Error("bundler history lost"));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  try { await register(); }
  finally { if (globals.mbBridgeLedger && globals.mbBridgeLedger !== previous) f.opened.push(globals.mbBridgeLedger); }
  const resumed = getLedger();
  await vi.waitFor(() => assert.equal(resumed.state(f.id).transactions.find(item => item.id === tx.id)!.status, "confirmed"));
  const settled = resumed.state(f.id);
  assert.equal(settled.transactions.find(item => item.id === tx.id)!.txHash, TX);
  assert.equal(settled.balances.walletReserved, "0.00");
  assert.equal(settled.balances.walletAvailable, "9.00");
  assert.equal(settled.balances.custodialAvailable, "9991.00");
  assert.equal(settled.reconciliation.balanced, true);
  assert.equal(f.initialize.mock.calls.length, 0);
});

test.each((["mb_to_wallet", "wallet_to_mb"] as const).flatMap(direction =>
  [null, "Reserva retida para conciliação manual."].flatMap(reason =>
    [false, true].map(markerBackup => ({ direction, reason, markerBackup }))),
).flatMap(row => [false, true].map(missingKey => ({ ...row, missingKey }))))(
  "manual $direction hold survives token recovery (missing key=$missingKey, reason=$reason, stale marker=$markerBackup)", async ({ direction, reason, markerBackup, missingKey }) => {
  const f = fixture();
  const tx = direction === "wallet_to_mb"
    ? (await f.queued()).tx
    : (await f.ledger.transfer(f.id, { direction, amount: "1" }, "manual-key-loss", NOW + 100)).transactions[0];
  f.ledger.db.prepare("UPDATE transfers SET token_address=NULL,status='unknown',settles_at=8640000000000000,failure_reason=? WHERE id=?").run(reason, tx.id);
  if (markerBackup) f.ledger.db.prepare("INSERT INTO transfer_token_recovery VALUES(?,?,?,?)")
    .run(tx.id, "unknown", 8640000000000000, "Contrato histórico indeterminado. A reserva exige conciliação manual.");
  const held = f.ledger.state(f.id);
  const clocks = "created_at,submitted_at,settles_at,broadcast_attempts,broadcast_budget_known,signed_payload";
  const before = f.ledger.db.prepare(`SELECT ${clocks} FROM transfers WHERE id=?`).get(tx.id);
  const reads = f.verify.mock.calls.length, sends = f.broadcast.mock.calls.length;
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  for (let restart = 0; restart < 3; restart++) {
    if (restart === 0 && missingKey) f.reopen(OTHER, false, true);
    f.reopen(OTHER, true);
    assertSameStateData(await f.ledger.advance(f.id, NOW + 1_000_000 + restart), held);
    assert.deepEqual(f.ledger.db.prepare(`SELECT ${clocks} FROM transfers WHERE id=?`).get(tx.id), before);
  }
  assert.equal(f.verify.mock.calls.length, reads);
  assert.equal(f.broadcast.mock.calls.length, sends);
});

test.each((["mb_to_wallet", "wallet_to_mb"] as const).flatMap(direction =>
  [false, true].map(missingKey => ({ direction, missingKey })),
))("valid saved $direction phase survives token recovery with NULL reason (missing key=$missingKey)", async ({ direction, missingKey }) => {
  const f = fixture();
  const tx = direction === "wallet_to_mb"
    ? (await f.queued()).tx
    : (await f.ledger.transfer(f.id, { direction, amount: "1" }, "saved-null-phase", NOW + 100)).transactions[0];
  const phase = f.ledger.db.prepare("SELECT status,settles_at,failure_reason FROM transfers WHERE id=?").get(tx.id)!;
  f.ledger.db.prepare("INSERT INTO transfer_token_recovery VALUES(?,?,?,?)")
    .run(tx.id, phase.status!, phase.settles_at!, phase.failure_reason!);
  f.ledger.db.prepare("UPDATE transfers SET token_address=NULL,status='unknown',settles_at=8640000000000000,failure_reason=NULL WHERE id=?").run(tx.id);
  if (missingKey) f.reopen(OTHER, false, true);
  f.reopen(OTHER, true);
  assert.deepEqual(f.ledger.db.prepare("SELECT status,settles_at,failure_reason FROM transfers WHERE id=?").get(tx.id), phase);
  f.getReceipt.mockResolvedValue(receipt(CANDIDATE));
  f.verify.mockResolvedValue({ status: "confirmed", blockNumber: 1n });
  const state = await f.ledger.advance(f.id, NOW + 4_500);
  assert.equal(state.transactions.find(item => item.id === tx.id)!.status, "confirmed");
  assert.equal(state.balances.custodialReserved, "0.00");
  assert.equal(state.balances.walletReserved, "0.00");
  assert.equal(state.reconciliation.balanced, true);
});
