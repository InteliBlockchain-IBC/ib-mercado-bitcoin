import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, getAddress } from "viem";
import {
  ENTRY_POINT_V06,
  mockUsdcAbi,
  type ExpectedTransfer,
  type UserOperationReceiptLike,
  type VerificationResult,
} from "../../src/lib/chain/index.ts";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { PrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import type { PersistedOperation } from "../../src/lib/wallet/wallet-provider.ts";

type Hex = `0x${string}`;
const TOKEN = getAddress(`0x${"1".repeat(40)}`);
const TREASURY = getAddress(`0x${"7".repeat(40)}`);
const USER = getAddress(`0x${"ab".repeat(20)}`);
const OWNER = getAddress(`0x${"0c".repeat(20)}`);
const TX = `0x${"cd".repeat(32)}` as Hex;
const USER_OP = `0x${"ee".repeat(32)}` as Hex;
const BUNDLE_TX = `0x${"bb".repeat(32)}` as Hex;
const NOW = 1_700_000_000_000;

function transferLog(value: bigint): UserOperationReceiptLike["logs"][number] {
  return {
    address: TOKEN,
    topics: encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer", args: { from: USER, to: TREASURY } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  };
}

function userOpReceipt(overrides: Partial<UserOperationReceiptLike> = {}): UserOperationReceiptLike {
  return {
    userOpHash: USER_OP,
    sender: USER,
    entryPoint: ENTRY_POINT_V06,
    success: true,
    logs: [transferLog(12_500_000n)],
    receipt: { transactionHash: BUNDLE_TX, blockNumber: 5n },
    ...overrides,
  };
}

function aaOperation(overrides: Partial<PersistedOperation> = {}): PersistedOperation {
  return {
    id: "tx-1",
    accountId: "account-1",
    direction: "wallet_to_mb",
    status: "submitted",
    amountCents: 1_250n,
    amountUnits: 12_500_000n,
    outcome: "confirmed",
    walletAddress: USER,
    ownerAddress: OWNER,
    fromAddress: USER,
    toAddress: TREASURY,
    txHash: null,
    userOpHash: USER_OP,
    createdAt: 1_000,
    submittedAt: 1_000,
    ...overrides,
  };
}

function makeProvider(verifyResult: VerificationResult | Error, receipt: UserOperationReceiptLike | null | Error = null) {
  let verifyCalls = 0;
  const verify = async (_client: unknown, _expected: ExpectedTransfer): Promise<VerificationResult> => {
    verifyCalls += 1;
    if (verifyResult instanceof Error) throw verifyResult;
    return verifyResult;
  };
  const getUserOperationReceipt = async () => {
    if (receipt instanceof Error) throw receipt;
    return receipt;
  };
  const provider = new PrivyWalletProvider({
    token: TOKEN,
    treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
    publicClient: {} as never,
    userOperations: { getUserOperationReceipt },
    verify,
  });
  return { provider, verifyCalls: () => verifyCalls };
}

test("receipt do bundler sem userOpHash, sender ou EntryPoint confiável não vira falha", async () => {
  const missingHash = userOpReceipt();
  Reflect.deleteProperty(missingHash, "userOpHash");
  await assert.rejects(() => makeProvider({ status: "confirmed", blockNumber: 1n }, missingHash).provider.observe(aaOperation()), /userOpHash/i);

  await assert.rejects(
    () => makeProvider({ status: "confirmed", blockNumber: 1n }, userOpReceipt({ sender: OWNER })).provider.observe(aaOperation()),
    /sender/i,
  );
  await assert.rejects(
    () => makeProvider({ status: "confirmed", blockNumber: 1n }, userOpReceipt({ entryPoint: OWNER })).provider.observe(aaOperation()),
    /EntryPoint/i,
  );
  await assert.rejects(
    () => makeProvider({ status: "confirmed", blockNumber: 1n }, userOpReceipt({ entryPoint: undefined })).provider.observe(aaOperation()),
    /EntryPoint/i,
  );
});

test("success=false do bundler nunca vira falha terminal", async () => {
  for (const verifyResult of [
    { status: "pending" as const },
    { status: "failed" as const, reason: "Transação revertida na rede." },
    { status: "confirmed" as const, blockNumber: 5n },
  ]) {
    const { provider, verifyCalls } = makeProvider(verifyResult, userOpReceipt({ success: false }));
    await assert.rejects(() => provider.observe(aaOperation()), /associação|eventos AA/i);
    assert.equal(verifyCalls(), 0, "resultado negativo do bundler não consulta o RPC");
  }
});

test("logs divergentes da UserOperation nunca viram falha terminal", async () => {
  for (const verifyResult of [
    { status: "pending" as const },
    { status: "failed" as const, reason: "Transação revertida na rede." },
    { status: "confirmed" as const, blockNumber: 5n },
  ]) {
    const { provider, verifyCalls } = makeProvider(verifyResult, userOpReceipt({ logs: [transferLog(1n)] }));
    await assert.rejects(() => provider.observe(aaOperation()), /associação|eventos AA/i);
    assert.equal(verifyCalls(), 0, "logs divergentes não consultam o RPC");
  }
});

test("transação revertida de terceiro informada pelo bundler não vira falha terminal", async () => {
  const falseAssociation = makeProvider({ status: "failed", reason: "Transação revertida na rede." }, userOpReceipt());
  await assert.rejects(() => falseAssociation.provider.observe(aaOperation()), /associação|eventos AA/i);
});

test("UserOperation válida continua confirmada", async () => {
  const { provider } = makeProvider({ status: "confirmed", blockNumber: 5n }, userOpReceipt());
  assert.deepEqual(await provider.observe(aaOperation()), { status: "confirmed", txHash: BUNDLE_TX });
});

function ledgerFixture() {
  let verifyResult: VerificationResult = { status: "pending" };
  let receipt: UserOperationReceiptLike | null = null;
  const provider = new PrivyWalletProvider({
    token: TOKEN,
    treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
    publicClient: {} as never,
    userOperations: { getUserOperationReceipt: async () => receipt },
    verify: async () => verifyResult,
  });
  const ledger = syntheticLedger(":memory:", provider, { observationTimeoutMs: 1_000, signatureTimeoutMs: 10_000 });
  onTestFinished(() => ledger.close());
  ledger.requestCode("privy@example.com", NOW);
  const login = ledger.login("privy@example.com", "123456", NOW);
  const accountId = ledger.accountForSession(login.token, NOW)!;
  ledger.linkWallet(accountId, USER, OWNER);
  return {
    ledger,
    accountId,
    setVerify: (result: VerificationResult) => { verifyResult = result; },
    setReceipt: (next: UserOperationReceiptLike | null) => { receipt = next; },
  };
}

test("mb_to_wallet: pendência mantém a reserva e só revert corroborado libera", async () => {
  const { ledger, accountId, setVerify } = ledgerFixture();
  const reserved = await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "12.34" }, "privy-direct-0001", NOW);
  assert.equal(reserved.transactions[0].status, "submitted");
  assert.equal(reserved.balances.custodialReserved, "12.34");

  let state = await ledger.advance(accountId, NOW + 1);
  assert.equal(state.transactions[0].status, "submitted");
  assert.equal(state.balances.custodialReserved, "12.34");

  state = await ledger.advance(accountId, NOW + 3_001);
  assert.equal(state.transactions[0].status, "unknown");
  assert.equal(state.balances.custodialReserved, "12.34");

  setVerify({ status: "failed", reason: "Transação revertida na rede." });
  state = await ledger.advance(accountId, NOW + 6_001);
  assert.equal(state.transactions[0].status, "failed");
  assert.equal(state.balances.custodialReserved, "0.00");
  assert.equal(state.balances.custodialAvailable, "10000.00");
  assert.equal(state.reconciliation.balanced, true);
});

test("wallet_to_mb: resultado negativo do bundler mantém a reserva em unknown", async () => {
  const { ledger, accountId, setVerify, setReceipt } = ledgerFixture();
  setVerify({ status: "confirmed", blockNumber: 1n });
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "10.00" }, "privy-fund-0001", NOW);
  await ledger.advance(accountId, NOW);

  const awaiting = await ledger.transfer(accountId, { direction: "wallet_to_mb", amount: "5.00" }, "privy-aa-0001", NOW + 10);
  assert.equal(awaiting.transactions[0].status, "awaiting_user_signature");
  assert.equal(awaiting.balances.walletReserved, "5.00");
  const transferId = awaiting.transactions[0].id;
  const submitted = ledger.submitUserOperation(accountId, transferId, USER_OP, NOW + 20);
  assert.equal(submitted.transactions[0].status, "submitted");

  setReceipt(userOpReceipt({ success: false, logs: [] }));
  let state = await ledger.advance(accountId, NOW + 21);
  assert.equal(state.transactions[0].status, "unknown");
  assert.equal(state.balances.walletReserved, "5.00");
  assert.match(state.transactions[0].failureReason ?? "", /associação|eventos AA/i);

  // Hash de uma transação revertida de terceiro, com logs coerentes: continua unknown.
  setReceipt(userOpReceipt({ logs: [transferLog(5_000_000n)] }));
  setVerify({ status: "failed", reason: "Transação revertida na rede." });
  state = await ledger.advance(accountId, NOW + 3_021);
  assert.equal(state.transactions[0].status, "unknown");
  assert.equal(state.balances.walletReserved, "5.00");
  assert.equal(state.balances.walletAvailable, "5.00");
  assert.equal(state.reconciliation.balanced, true);
});

test("wallet_to_mb confirmada continua creditando a conta custodial", async () => {
  const { ledger, accountId, setVerify, setReceipt } = ledgerFixture();
  setVerify({ status: "confirmed", blockNumber: 1n });
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "10.00" }, "privy-fund-0002", NOW);
  await ledger.advance(accountId, NOW);

  const awaiting = await ledger.transfer(accountId, { direction: "wallet_to_mb", amount: "5.00" }, "privy-aa-0002", NOW + 10);
  ledger.submitUserOperation(accountId, awaiting.transactions[0].id, USER_OP, NOW + 20);
  setReceipt(userOpReceipt({ logs: [transferLog(5_000_000n)] }));

  const state = await ledger.advance(accountId, NOW + 21);
  assert.equal(state.transactions[0].status, "confirmed");
  assert.equal(state.balances.walletReserved, "0.00");
  assert.equal(state.balances.walletAvailable, "5.00");
  assert.equal(state.balances.custodialAvailable, "9995.00");
  assert.equal(state.reconciliation.balanced, true);
});
