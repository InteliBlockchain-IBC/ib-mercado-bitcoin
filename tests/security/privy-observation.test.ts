import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, parseAbi, toHex } from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import {
  ENTRY_POINT_V06,
  encodeTransferCall,
  parseSignedUserOperation,
  mockUsdcAbi,
  type ExpectedTransfer,
  type ReceiptReader,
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
const SMART_ACCOUNT_EXECUTE_ABI = parseAbi(["function execute(address target, uint256 value, bytes data)"]);
const operationCallData = (amountUnits: bigint) => encodeFunctionData({
  abi: SMART_ACCOUNT_EXECUTE_ABI,
  functionName: "execute",
  args: [TOKEN, 0n, encodeTransferCall(TREASURY, amountUnits)],
});
const SIGNED_OPERATION = {
  sender: USER, nonce: 0n, initCode: "0x",
  callData: operationCallData(5_000_000n),
  callGasLimit: 100_000n, verificationGasLimit: 100_000n, preVerificationGas: 21_000n,
  maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, paymasterAndData: "0x", signature: "0x1234",
} as const;
type SignedOperationFixture = Omit<typeof SIGNED_OPERATION, "nonce" | "sender" | "callData"> & {
  nonce: bigint;
  sender: Hex;
  callData: Hex;
};
const USER_OP = getUserOperationHash({
  chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6",
  userOperation: SIGNED_OPERATION,
});
const BLOCK_HASH = `0x${"aa".repeat(32)}` as Hex;
const BUNDLE_TX = `0x${"bb".repeat(32)}` as Hex;
const NOW = 1_700_000_000_000;

function transferLog(
  value: bigint,
  from: Hex = USER,
  to: Hex = TREASURY,
): UserOperationReceiptLike["logs"][number] {
  return {
    address: TOKEN,
    topics: encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer", args: { from, to } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  };
}

const USER_OPERATION_EVENT_ABI = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
const BEFORE_EXECUTION_ABI = parseAbi(["event BeforeExecution()"]);

function beforeExecutionLog(): UserOperationReceiptLike["logs"][number] {
  return {
    address: ENTRY_POINT_V06,
    topics: encodeEventTopics({
      abi: BEFORE_EXECUTION_ABI,
      eventName: "BeforeExecution",
    }) as Hex[],
    data: "0x",
  };
}


/** Log v0.6 emitido pelo EntryPoint depois da execução de cada UserOperation do bundle. */
function userOperationEventLog(
  userOpHash: Hex,
  sender: Hex = USER,
  success = true,
  nonce = 0n,
): UserOperationReceiptLike["logs"][number] {
  return {
    address: ENTRY_POINT_V06,
    topics: encodeEventTopics({
      abi: USER_OPERATION_EVENT_ABI,
      eventName: "UserOperationEvent",
      args: { userOpHash, sender, paymaster: getAddress(`0x${"0".repeat(40)}`) },
    }) as Hex[],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [nonce, success, 0n, 0n],
    ),
  };
}

function userOpReceipt(overrides: Partial<UserOperationReceiptLike> = {}): UserOperationReceiptLike {
  return {
    userOpHash: USER_OP,
    sender: USER,
    entryPoint: ENTRY_POINT_V06,
    success: true,
    logs: [beforeExecutionLog(), transferLog(12_500_000n), userOperationEventLog(USER_OP)],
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

/** Receipt RPC sintético do bundle; o provider usa o `verifyTransfer` real (sem injeção). */
function rpcReceipt(
  logs: UserOperationReceiptLike["logs"],
  operations: readonly SignedOperationFixture[] = [SIGNED_OPERATION],
): ReceiptReader {
  return {
    getChainId: async () => 11155111,
    getTransaction: async ({ hash }) => ({
      hash, blockHash: BLOCK_HASH, blockNumber: 5n, to: ENTRY_POINT_V06,
      input: encodeFunctionData({ abi: entryPoint06Abi, functionName: "handleOps", args: [operations, TREASURY] }),
    }),
    getTransactionReceipt: async ({ hash }) => ({
      status: "success", transactionHash: hash, blockHash: BLOCK_HASH, blockNumber: 5n,
      logs: logs.map((log, logIndex) => ({
        ...log, blockHash: BLOCK_HASH, blockNumber: 5n, transactionHash: hash, logIndex, removed: false,
      })),
    }),
  };
}

function makeDefaultProvider(
  receipt: UserOperationReceiptLike,
  rpcLogs: UserOperationReceiptLike["logs"] = receipt.logs,
  operations: readonly SignedOperationFixture[] = [SIGNED_OPERATION],
) {
  return new PrivyWalletProvider({
    token: TOKEN,
    treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
    publicClient: rpcReceipt(rpcLogs, operations),
    userOperations: { getUserOperationReceipt: async () => receipt },
  });
}

/** Um erro de associação também mantém a reserva; o teste só exige que não confirme. */
async function observeWithoutThrowing(
  provider: PrivyWalletProvider,
  operation: PersistedOperation = aaOperation(),
) {
  try {
    return await provider.observe(operation);
  } catch {
    return null;
  }
}

test("bundler apenas descobre o bundle; confirmação positiva vem do receipt RPC", async () => {
  const inconsistentBundler = userOpReceipt({
    userOpHash: BUNDLE_TX,
    sender: OWNER,
    entryPoint: OWNER,
    success: false,
    logs: [transferLog(1n)],
  });
  const rpcLogs = [beforeExecutionLog(), transferLog(12_500_000n), userOperationEventLog(USER_OP)];
  assert.deepEqual(
    await makeDefaultProvider(inconsistentBundler, rpcLogs).observe(aaOperation()),
    { status: "confirmed", txHash: BUNDLE_TX },
  );
});

test("AUD-001: evento ausente/ambíguo, fora do segmento ou revertido não confirma", async () => {
  const otherOperation = { ...SIGNED_OPERATION, callData: operationCallData(12_500_000n) };
  const otherOp = getUserOperationHash({
    chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6",
    userOperation: otherOperation,
  });
  const targetOperation = { ...SIGNED_OPERATION, nonce: 1n, callData: operationCallData(1n) };
  const targetOp = getUserOperationHash({
    chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6",
    userOperation: targetOperation,
  });
  const withoutEvent = await observeWithoutThrowing(makeDefaultProvider(
    userOpReceipt({ logs: [beforeExecutionLog(), transferLog(12_500_000n)] }),
  ));
  const foreignReceipt = userOpReceipt({
    userOpHash: targetOp,
    logs: [
      beforeExecutionLog(),
      transferLog(12_500_000n),
      userOperationEventLog(otherOp),
      transferLog(1n),
      userOperationEventLog(targetOp, USER, true, 1n),
    ],
  });
  const foreignSegment = await observeWithoutThrowing(
    makeDefaultProvider(foreignReceipt, foreignReceipt.logs, [otherOperation, targetOperation]),
    aaOperation({ userOpHash: targetOp }),
  );
  const revertedEvent = await makeDefaultProvider(
    userOpReceipt({
      logs: [beforeExecutionLog(), transferLog(12_500_000n), userOperationEventLog(USER_OP, USER, false)],
    }),
  ).observe(aaOperation());
  const duplicateEvent = await observeWithoutThrowing(makeDefaultProvider(
    userOpReceipt({
      logs: [
        beforeExecutionLog(),
        transferLog(12_500_000n),
        userOperationEventLog(USER_OP),
        transferLog(12_500_000n),
        userOperationEventLog(USER_OP),
      ],
    }),
  ));
  const duplicateTransfer = await observeWithoutThrowing(makeDefaultProvider(
    userOpReceipt({
      logs: [
        beforeExecutionLog(),
        transferLog(12_500_000n),
        transferLog(12_500_000n),
        userOperationEventLog(USER_OP),
      ],
    }),
  ));
  assert.notEqual(withoutEvent?.status, "confirmed", "sem UserOperationEvent do userOpHash alvo a associação não está provada");
  assert.notEqual(foreignSegment?.status, "confirmed", "o Transfer pertence ao segmento anterior, não ao segmento da op alvo");
  assert.deepEqual(revertedEvent, {
    status: "failed",
    reason: "UserOperation revertida pelo EntryPoint.",
    txHash: BUNDLE_TX,
  });
  assert.notEqual(duplicateEvent?.status, "confirmed", "eventos alvo duplicados são evidência ambígua");
  assert.notEqual(duplicateTransfer?.status, "confirmed", "dois Transfers exatos no mesmo segmento são evidência ambígua");
});

test("AUD-001: evento alvo com Transfer no segmento imediatamente anterior confirma em bundle compartilhado", async () => {
  const otherOperation = { ...SIGNED_OPERATION, sender: OWNER, callData: operationCallData(99n) };
  const otherOp = getUserOperationHash({
    chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6",
    userOperation: otherOperation,
  });
  const receipt = userOpReceipt({
    logs: [
      beforeExecutionLog(),
      transferLog(99n, OWNER),
      userOperationEventLog(otherOp, OWNER),
      transferLog(5_000_000n),
      userOperationEventLog(USER_OP),
    ],
  });
  const outcome = await observeWithoutThrowing(
    makeDefaultProvider(receipt, receipt.logs, [otherOperation, SIGNED_OPERATION]),
    aaOperation({ amountCents: 500n, amountUnits: 5_000_000n }),
  );
  assert.deepEqual(outcome, { status: "confirmed", txHash: BUNDLE_TX });
});

test("transação revertida de terceiro informada pelo bundler não vira falha terminal", async () => {
  const falseAssociation = makeProvider({
    status: "failed",
    reason: "Transação revertida na rede.",
    failureEvidence: "transaction",
  }, userOpReceipt());
  await assert.rejects(() => falseAssociation.provider.observe(aaOperation()), /associação|eventos AA|EntryPoint|conciliação/i);
});

test("UserOperation válida continua confirmada", async () => {
  const { provider } = makeProvider({ status: "confirmed", blockNumber: 5n }, userOpReceipt());
  assert.deepEqual(await provider.observe(aaOperation()), { status: "confirmed", txHash: BUNDLE_TX });
});

test.each([
  ["current durable signed row", false, false, true],
  ["legacy hash-only row", true, true, false],
  ["legacy row upgraded by a signed submission", true, false, true],
] as const)(
  "AUD-001: attributed failure refunds only durable signed provenance (%s)",
  async (_label, markLegacy, hashOnly, shouldRefund) => {
    const observedOperation = hashOnly ? { ...SIGNED_OPERATION, callData: "0x1234" as Hex } : SIGNED_OPERATION;
    const observedHash = getUserOperationHash({
      chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6", userOperation: observedOperation,
    });
    let bundlerReceipt: UserOperationReceiptLike | null = null;
    let rpcLogs: UserOperationReceiptLike["logs"] = [transferLog(10_000_000n, TREASURY, USER)];
    const provider = new PrivyWalletProvider({
      token: TOKEN,
      treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
      publicClient: {
        getChainId: async () => 11155111,
        getTransaction: (args) => rpcReceipt(rpcLogs, [observedOperation]).getTransaction(args),
        getTransactionReceipt: (args) => rpcReceipt(rpcLogs, [observedOperation]).getTransactionReceipt(args),
      },
      userOperations: { getUserOperationReceipt: async () => bundlerReceipt },
      broadcast: async () => {},
    });
    const ledger = syntheticLedger(":memory:", provider);
    onTestFinished(() => ledger.close());
    ledger.requestCode("attributed-failure@example.test", NOW);
    const login = ledger.login("attributed-failure@example.test", "123456", NOW);
    const accountId = ledger.accountForSession(login.token, NOW)!;
    ledger.linkWallet(accountId, USER, OWNER);

    await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "10" }, "fund-attributed-0001", NOW);
    await ledger.advance(accountId, NOW + 1);
    const awaiting = await ledger.transfer(
      accountId,
      { direction: "wallet_to_mb", amount: "5" },
      "fail-attributed-0001",
      NOW + 10,
    );
    const operationId = awaiting.transactions[0].id;
    if (markLegacy) {
      ledger.db.prepare("UPDATE transfers SET simulation_id = ? WHERE id = ?").run(
        hashOnly ? "legacy-hash-only" : "legacy-before-signed-submission",
        operationId,
      );
    }
    const signed = hashOnly ? undefined : parseSignedUserOperation(
      JSON.parse(JSON.stringify(SIGNED_OPERATION, (_key, value) => typeof value === "bigint" ? toHex(value) : value)),
      awaiting.transactions[0].signatureRequest,
    );
    if (signed) assert.equal(signed.hash, observedHash);
    ledger.submitUserOperation(accountId, operationId, observedHash, NOW + 20, signed?.payload, hashOnly);
    await ledger.advance(accountId, NOW + 21);
    const persisted = ledger.db.prepare("SELECT signed_payload FROM transfers WHERE id = ?").get(operationId) as {
      signed_payload: string | null;
    };
    assert.equal(persisted.signed_payload, null, "a proveniência durável continua válida depois de descartar o payload transmitido");
    bundlerReceipt = userOpReceipt();
    rpcLogs = [beforeExecutionLog(), userOperationEventLog(observedHash, USER, false)];

    let state = await ledger.advance(accountId, NOW + 3_021);
    const observed = state.transactions.find(({ id }) => id === operationId)!;
    assert.equal(observed.status, shouldRefund ? "failed" : "unknown");
    assert.equal(observed.txHash, shouldRefund ? BUNDLE_TX : null);
    assert.equal(observed.settledAt === null, !shouldRefund);
    assert.equal(state.balances.walletReserved, shouldRefund ? "0.00" : "5.00");
    assert.equal(state.balances.walletAvailable, shouldRefund ? "10.00" : "5.00");
    assert.equal(state.balances.custodialAvailable, "9990.00");
    assert.equal(state.reconciliation.balanced, true);
    if (!shouldRefund) assert.match(observed.failureReason ?? "", /conciliação|reserva/i);

    state = await ledger.advance(accountId, NOW + 6_021);
    assert.equal(state.balances.walletReserved, shouldRefund ? "0.00" : "5.00");
    assert.equal(state.balances.walletAvailable, shouldRefund ? "10.00" : "5.00", "a observação não pode duplicar estorno");
    assert.equal(state.reconciliation.balanced, true);
  },
);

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

  setVerify({ status: "failed", reason: "Transação revertida na rede.", failureEvidence: "transaction" });
  state = await ledger.advance(accountId, NOW + 6_001);
  assert.equal(state.transactions[0].status, "failed");
  assert.equal(state.balances.custodialReserved, "0.00");
  assert.equal(state.balances.custodialAvailable, "10000.00");
  assert.equal(state.reconciliation.balanced, true);
});

test("wallet_to_mb: falha RPC não atribuída mantém a reserva em unknown", async () => {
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
  setVerify({
    status: "failed",
    reason: "Transação revertida sem atribuição à UserOperation.",
    failureEvidence: "transaction",
  });
  let state = await ledger.advance(accountId, NOW + 21);
  assert.equal(state.transactions[0].status, "unknown");
  assert.equal(state.balances.walletReserved, "5.00");
  assert.match(state.transactions[0].failureReason ?? "", /atribuída|conciliação/i);

  // Hash de uma transação revertida de terceiro, com logs coerentes: continua unknown.
  setReceipt(userOpReceipt({ logs: [transferLog(5_000_000n), userOperationEventLog(USER_OP)] }));
  setVerify({ status: "failed", reason: "Transação revertida na rede.", failureEvidence: "transaction" });
  state = await ledger.advance(accountId, NOW + 3_021);
  assert.equal(state.transactions[0].status, "unknown");
  assert.equal(state.balances.walletReserved, "5.00");
  assert.equal(state.balances.walletAvailable, "5.00");
  assert.equal(state.reconciliation.balanced, true);
});

test.each([false, true])("wallet_to_mb confirmation credits once (legacy=%s)", async (legacy) => {
  const { ledger, accountId, setVerify, setReceipt } = ledgerFixture();
  setVerify({ status: "confirmed", blockNumber: 1n });
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "10.00" }, "privy-fund-0002", NOW);
  await ledger.advance(accountId, NOW);

  const awaiting = await ledger.transfer(accountId, { direction: "wallet_to_mb", amount: "5.00" }, "privy-aa-0002", NOW + 10);
  const transferId = awaiting.transactions[0].id;
  if (legacy) ledger.db.prepare("UPDATE transfers SET simulation_id = ? WHERE id = ?").run("legacy-confirmation", transferId);
  ledger.submitUserOperation(accountId, transferId, USER_OP, NOW + 20, undefined, legacy);
  setReceipt(userOpReceipt({ logs: [transferLog(5_000_000n), userOperationEventLog(USER_OP)] }));

  const state = await ledger.advance(accountId, NOW + 21);
  assert.equal(state.transactions[0].status, "confirmed");
  assert.equal(state.balances.walletReserved, "0.00");
  assert.equal(state.balances.walletAvailable, "5.00");
  assert.equal(state.balances.custodialAvailable, "9995.00");
  assert.equal(state.reconciliation.balanced, true);
  const replayed = await ledger.advance(accountId, NOW + 3_021);
  assert.equal(replayed.balances.custodialAvailable, "9995.00");
  assert.equal(replayed.balances.walletAvailable, "5.00");
});
