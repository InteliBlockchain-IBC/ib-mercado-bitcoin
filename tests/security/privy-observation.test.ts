import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, onTestFinished, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, keccak256, parseAbi, toHex } from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import {
  ENTRY_POINT_V06,
  encodeTransferCall,
  parseSignedUserOperation,
  mockUsdcAbi,
  type ExpectedTransfer,
  type ReceiptReader,
  type ReceiptTransaction,
  type TransferReceipt,
  type UserOperationReceiptLike,
  type VerificationResult,
} from "../../src/lib/chain/index.ts";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { PrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import type { PersistedOperation } from "../../src/lib/wallet/wallet-provider.ts";
import { POST } from "../../src/app/api/[...path]/route.ts";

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
  callData: operationCallData(12_500_000n),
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
const discoveredCandidates: string[] = [];
afterEach(() => { discoveredCandidates.length = 0; });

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
    token: TOKEN,
    txHash: null,
    candidateTxHash: null,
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
    confirmationClient: {} as never,
    userOperations: { getUserOperationReceipt },
    verify,
  });
  return { provider, verifyCalls: () => verifyCalls };
}

interface MinedTransaction extends ReceiptTransaction {
  typeHex: "0x2";
  blockHash: Hex;
  blockNumber: bigint;
  transactionIndex: number;
  gasPrice: bigint;
}

function minedTransaction(hash: Hex, from: Hex, to: Hex, input: Hex): MinedTransaction {
  return {
    hash, from, to, input, blockHash: BLOCK_HASH, blockNumber: 5n, transactionIndex: 0,
    nonce: 0, value: 0n, gas: 1_000_000n, chainId: 11155111, type: "eip1559", typeHex: "0x2",
    gasPrice: 2n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, accessList: [],
    r: TX, s: BLOCK_HASH, v: 0n, yParity: 0,
  };
}

function receiptBloom(logs: UserOperationReceiptLike["logs"]): Hex {
  const bloom = Buffer.alloc(256);
  const include = (value: Hex) => {
    const digest = Buffer.from(keccak256(value).slice(2), "hex");
    for (let offset = 0; offset < 6; offset += 2) {
      const bit = digest.readUInt16BE(offset) & 2047;
      const byte = 255 - (bit >> 3);
      bloom[byte] = bloom[byte]! | (1 << (bit & 7));
    }
  };
  for (const log of logs) {
    include(log.address);
    for (const topic of log.topics) include(topic);
  }
  return `0x${bloom.toString("hex")}`;
}

function minedReceipt(transaction: MinedTransaction, logs: UserOperationReceiptLike["logs"]): TransferReceipt {
  return {
    status: "success", transactionHash: transaction.hash, blockHash: transaction.blockHash, blockNumber: transaction.blockNumber,
    from: transaction.from, to: transaction.to, contractAddress: null, transactionIndex: transaction.transactionIndex, type: transaction.type,
    gasUsed: 75_000n, cumulativeGasUsed: 75_000n, effectiveGasPrice: transaction.gasPrice, logsBloom: receiptBloom(logs),
    logs: logs.map((log, logIndex) => ({
      ...log, blockHash: transaction.blockHash, blockNumber: transaction.blockNumber,
      transactionHash: transaction.hash, transactionIndex: transaction.transactionIndex, logIndex, removed: false,
    })),
  };
}

/** Receipt RPC sintético do bundle; o provider usa o `verifyTransfer` real (sem injeção). */
function rpcReceipt(
  logs: UserOperationReceiptLike["logs"],
  operations: readonly SignedOperationFixture[] = [SIGNED_OPERATION],
): ReceiptReader {
  const input = encodeFunctionData({ abi: entryPoint06Abi, functionName: "handleOps", args: [operations, TREASURY] });
  return {
    getChainId: async () => 11155111,
    getBlock: async () => ({ number: 5n, hash: BLOCK_HASH }),
    getTransaction: async ({ hash }) => minedTransaction(hash, OWNER, ENTRY_POINT_V06, input),
    getTransactionReceipt: async ({ hash }) => minedReceipt(minedTransaction(hash, OWNER, ENTRY_POINT_V06, input), logs),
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
    confirmationClient: rpcReceipt(rpcLogs, operations),
    userOperations: { getUserOperationReceipt: async () => receipt },
  });
}

/** Um erro de associação também mantém a reserva; o teste só exige que não confirme. */
async function observeWithoutThrowing(
  provider: PrivyWalletProvider,
  operation: PersistedOperation = aaOperation(),
) {
  try {
    return await provider.observe(operation, NOW, hash => discoveredCandidates.push(hash));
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
    await makeDefaultProvider(inconsistentBundler, rpcLogs).observe(aaOperation(), NOW, hash => discoveredCandidates.push(hash)),
    { status: "confirmed", txHash: BUNDLE_TX },
  );
  assert.deepEqual(discoveredCandidates, [BUNDLE_TX]);
});

test.each(["primary", "secondary"] as const)("real dual verifier retains discovery independently of a %s chain initialization outage", async failedReader => {
  const logs = [beforeExecutionLog(), transferLog(12_500_000n), userOperationEventLog(USER_OP)];
  let unavailable = true;
  const readers = (["primary", "secondary"] as const).map(name => ({
    ...rpcReceipt(logs),
    async getChainId() {
      if (unavailable && name === failedReader) throw new Error("synthetic reader outage");
      return 11155111;
    },
  }));
  const lookup = vi.fn(async (): Promise<UserOperationReceiptLike | null> => userOpReceipt({ logs }));
  const initialize = vi.fn(async () => { await Promise.all(readers.map(reader => reader.getChainId())); });
  const provider = new PrivyWalletProvider({
    token: TOKEN, treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
    publicClient: readers[0]!, confirmationClient: readers[1]!, userOperations: { getUserOperationReceipt: lookup }, initialize,
  });
  let retained: string | null = null;
  const persist = (hash: string) => { retained = hash; };
  assert.deepEqual(await provider.observe(aaOperation(), NOW, persist), { status: "pending", candidateTxHash: BUNDLE_TX });
  assert.equal(retained, BUNDLE_TX);
  assert.equal(initialize.mock.calls.length, 0, "observation relies on the verifier's chain checks, not an admission gate");
  unavailable = false;
  lookup.mockRejectedValue(new Error("bundler history lost"));
  assert.deepEqual(await provider.observe(aaOperation({ candidateTxHash: retained }), NOW, persist), { status: "confirmed", txHash: BUNDLE_TX });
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
      logs: [beforeExecutionLog(), userOperationEventLog(USER_OP, USER, false)],
    }),
  ).observe(aaOperation(), NOW, hash => discoveredCandidates.push(hash));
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

test("contradictory no-paymaster failure with retained Transfer is unsupported, not a refund", async () => {
  const logs = [beforeExecutionLog(), transferLog(12_500_000n), userOperationEventLog(USER_OP, USER, false)];
  const result = await makeDefaultProvider(userOpReceipt({ logs })).observe(aaOperation(), NOW, hash => discoveredCandidates.push(hash));
  assert.equal(result.status, "pending");
});

test("AUD-001: evento alvo com Transfer no segmento imediatamente anterior confirma em bundle compartilhado", async () => {
  const otherOperation = { ...SIGNED_OPERATION, sender: OWNER, callData: operationCallData(99n) };
  const otherOp = getUserOperationHash({
    chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6",
    userOperation: otherOperation,
  });
  const targetOperation = { ...SIGNED_OPERATION, callData: operationCallData(5_000_000n) };
  const targetHash = getUserOperationHash({
    chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6", userOperation: targetOperation,
  });
  const receipt = userOpReceipt({
    logs: [
      beforeExecutionLog(),
      transferLog(99n, OWNER),
      userOperationEventLog(otherOp, OWNER),
      transferLog(5_000_000n),
      userOperationEventLog(targetHash),
    ],
  });
  const outcome = await observeWithoutThrowing(
    makeDefaultProvider(receipt, receipt.logs, [otherOperation, targetOperation]),
    aaOperation({ userOpHash: targetHash, amountCents: 500n, amountUnits: 5_000_000n }),
  );
  assert.deepEqual(outcome, { status: "confirmed", txHash: BUNDLE_TX });
});

test("transação revertida de terceiro informada pelo bundler não vira falha terminal", async () => {
  const falseAssociation = makeProvider({
    status: "failed",
    reason: "Transação revertida na rede.",
    failureEvidence: "transaction",
  }, userOpReceipt());
  assert.deepEqual(await falseAssociation.provider.observe(aaOperation(), NOW, hash => discoveredCandidates.push(hash)), { status: "pending", candidateTxHash: BUNDLE_TX });
});

test("UserOperation válida continua confirmada", async () => {
  const { provider } = makeProvider({ status: "confirmed", blockNumber: 5n }, userOpReceipt());
  assert.deepEqual(await provider.observe(aaOperation(), NOW, hash => discoveredCandidates.push(hash)), { status: "confirmed", txHash: BUNDLE_TX });
});

test("old-token direct receipt is observable after config changes; new-token receipt cannot settle it", async () => {
  const configuredToken = `0x${"22".repeat(20)}` as const;
  let logs: UserOperationReceiptLike["logs"] = [{ ...transferLog(12_500_000n, TREASURY, USER), address: configuredToken }];
  const reader = (): ReceiptReader => ({
    getChainId: async () => 11155111,
    getBlock: async () => ({ number: 5n, hash: BLOCK_HASH }),
    getTransaction: async ({ hash }) => minedTransaction(hash, TREASURY, TOKEN, encodeTransferCall(USER, 12_500_000n)),
    getTransactionReceipt: async ({ hash }) => minedReceipt(minedTransaction(hash, TREASURY, TOKEN, encodeTransferCall(USER, 12_500_000n)), logs),
  });
  const provider = new PrivyWalletProvider({
    token: configuredToken, treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
    publicClient: reader(), confirmationClient: reader(), userOperations: { getUserOperationReceipt: async () => null },
  });
  const operation = aaOperation({ direction: "mb_to_wallet", txHash: TX, userOpHash: null, fromAddress: TREASURY, toAddress: USER });
  assert.equal((await provider.observe(operation, NOW, hash => discoveredCandidates.push(hash))).status, "pending");
  logs = [transferLog(12_500_000n, TREASURY, USER)];
  assert.equal((await provider.observe(operation, NOW, hash => discoveredCandidates.push(hash))).status, "confirmed");
});

test.each([
  ["current durable signed row", false, false, true, false],
  ["legacy hash-only row", true, true, false, false],
  ["legacy row upgraded by a signed submission", true, false, true, false],
  ["contradictory no-paymaster failure retains reservation", false, false, false, true],
] as const)(
  "AUD-001: attributed failure refunds only durable signed provenance (%s)",
  async (_label, markLegacy, hashOnly, shouldRefund, contradictory) => {
    const observedOperation = { ...SIGNED_OPERATION, callData: hashOnly ? "0x1234" as Hex : operationCallData(5_000_000n) };
    const observedHash = getUserOperationHash({
      chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6", userOperation: observedOperation,
    });
    let bundlerReceipt: UserOperationReceiptLike | null = null;
    let rpcLogs: UserOperationReceiptLike["logs"] = [transferLog(10_000_000n, TREASURY, USER)];
    let safeBlock = 5n;
    const previousBlockHash = `0x${"99".repeat(32)}` as Hex;
    const provider = new PrivyWalletProvider({
      token: TOKEN,
      validateTokenContract: async () => {},
      treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX }) },
      publicClient: {
        getChainId: async () => 11155111,
        getBlock: async (args) => ({ number: "blockTag" in args ? safeBlock : 5n, hash: "blockTag" in args && safeBlock < 5n ? previousBlockHash : BLOCK_HASH }),
        getTransaction: async (args) => args.hash === TX
          ? minedTransaction(TX, TREASURY, TOKEN, encodeTransferCall(USER, 10_000_000n))
          : rpcReceipt(rpcLogs, [observedOperation]).getTransaction(args),
        getTransactionReceipt: async (args) => args.hash === TX
          ? minedReceipt(minedTransaction(TX, TREASURY, TOKEN, encodeTransferCall(USER, 10_000_000n)), rpcLogs)
          : rpcReceipt(rpcLogs, [observedOperation]).getTransactionReceipt(args),
      },
      confirmationClient: {
        getChainId: async () => 11155111,
        getBlock: async (args) => ({ number: "blockTag" in args ? safeBlock : 5n, hash: "blockTag" in args && safeBlock < 5n ? previousBlockHash : BLOCK_HASH }),
        getTransaction: async (args) => args.hash === TX
          ? minedTransaction(TX, TREASURY, TOKEN, encodeTransferCall(USER, 10_000_000n))
          : rpcReceipt(rpcLogs, [observedOperation]).getTransaction(args),
        getTransactionReceipt: async (args) => args.hash === TX
          ? minedReceipt(minedTransaction(TX, TREASURY, TOKEN, encodeTransferCall(USER, 10_000_000n)), rpcLogs)
          : rpcReceipt(rpcLogs, [observedOperation]).getTransactionReceipt(args),
      },
      userOperations: { getUserOperationReceipt: async () => bundlerReceipt },
      broadcast: async () => {},
    });
    const ledger = syntheticLedger(":memory:", provider);
    onTestFinished(() => ledger.close());
    const globals = globalThis as typeof globalThis & { mbBridgeLedger?: Ledger };
    const previous = globals.mbBridgeLedger;
    globals.mbBridgeLedger = ledger;
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW + 20);
    vi.stubEnv("ALCHEMY_RPC_URL", "https://primary.example.test/rpc");
    vi.stubEnv("CONFIRMATION_RPC_URL", "https://secondary.example.test/rpc");
    vi.stubEnv("PIMLICO_API_KEY", "synthetic-test-key");
    onTestFinished(() => { globals.mbBridgeLedger = previous; clock.mockRestore(); vi.unstubAllEnvs(); });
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
      JSON.parse(JSON.stringify(observedOperation, (_key, value) => typeof value === "bigint" ? toHex(value) : value)),
      awaiting.transactions[0].signatureRequest,
    );
    if (signed) assert.equal(signed.hash, observedHash);
    if (!markLegacy) {
      const rejected = await POST(new Request(`http://localhost/api/transfers/${operationId}/submission`, {
        method: "POST", headers: { origin: "http://localhost", "content-type": "application/json", cookie: `mb_demo_session=${login.token}` },
        body: JSON.stringify({ userOpHash: observedHash }),
      }));
      assert.equal(rejected.status, 409);
      assert.equal((await rejected.json()).error.code, "SIGNED_USER_OPERATION_REQUIRED");
    }
    const suffix = hashOnly ? "submission" : "rpc";
    const raw = JSON.parse(JSON.stringify(observedOperation, (_key, value) => typeof value === "bigint" ? toHex(value) : value));
    const body = hashOnly ? { userOpHash: observedHash } : { jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [raw, ENTRY_POINT_V06] };
    const response = await POST(new Request(`http://localhost/api/transfers/${operationId}/${suffix}`, {
      method: "POST", headers: { origin: "http://localhost", "content-type": "application/json", cookie: `mb_demo_session=${login.token}` }, body: JSON.stringify(body),
    }));
    assert.equal(response.status, 200);
    if (!hashOnly) assert.equal((await response.json()).result, observedHash);
    await ledger.advance(accountId, NOW + 21);
    if (signed) {
      await ledger.advance(accountId, NOW + 3_021);
      await ledger.advance(accountId, NOW + 6_021);
    }
    const persisted = ledger.db.prepare("SELECT signed_payload FROM transfers WHERE id = ?").get(operationId) as {
      signed_payload: string | null;
    };
    assert.equal(persisted.signed_payload, null, "a proveniência durável continua válida após esgotar os envios sem receipt");
    bundlerReceipt = userOpReceipt();
    rpcLogs = [beforeExecutionLog(), ...(contradictory ? [transferLog(5_000_000n)] : []), userOperationEventLog(observedHash, USER, false)];
    safeBlock = 4n;

    let state = await ledger.advance(accountId, NOW + 1_000_021);
    assert.equal(state.balances.walletReserved, "5.00", "uma falha fora do safe não pode estornar, mesmo após limpar os bytes");
    assert.equal(state.transactions.find(({ id }) => id === operationId)!.txHash, null);
    safeBlock = 5n;
    state = await ledger.advance(accountId, NOW + 2_000_021);
    const observed = state.transactions.find(({ id }) => id === operationId)!;
    assert.equal(observed.status, shouldRefund ? "failed" : "unknown");
    assert.equal(observed.txHash, shouldRefund ? BUNDLE_TX : null);
    assert.equal(observed.settledAt === null, !shouldRefund);
    assert.equal(state.balances.walletReserved, shouldRefund ? "0.00" : "5.00");
    assert.equal(state.balances.walletAvailable, shouldRefund ? "10.00" : "5.00");
    assert.equal(state.balances.custodialAvailable, "9990.00");
    assert.equal(state.reconciliation.balanced, true);
    if (!shouldRefund) assert.match(observed.failureReason ?? "", /conciliação|reserva/i);

    state = await ledger.advance(accountId, NOW + 3_000_021);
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
    confirmationClient: {} as never,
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
  assert.equal(state.transactions[0].status, "submitted");
  assert.equal(state.balances.walletReserved, "5.00");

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
