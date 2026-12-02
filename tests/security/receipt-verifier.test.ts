import { describe, expect, it } from "vitest";
import { createPublicClient, custom, encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, parseAbi } from "viem";
import { entryPoint06Abi } from "viem/account-abstraction";
import {
  ENTRY_POINT_V06, encodeTransferCall, mockUsdcAbi, verifyTransfer,
  type ExpectedTransfer, type ReceiptBlock, type ReceiptReader, type ReceiptTransaction, type TransferReceipt,
} from "../../src/lib/chain/index.ts";

const SEPOLIA = 11155111;
const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const OTHER_TOKEN = "0x9999999999999999999999999999999999999999" as const;
const FROM = "0x2222222222222222222222222222222222222222" as const;
const TO = "0x3333333333333333333333333333333333333333" as const;
const STRANGER = "0x4444444444444444444444444444444444444444" as const;
const BUNDLER = "0x5555555555555555555555555555555555555555" as const;
const ZERO = "0x0000000000000000000000000000000000000000" as const;
const HASH = `0x${"ab".repeat(32)}` as const;
const BLOCK_HASH = `0x${"ef".repeat(32)}` as const;
const OTHER_HASH = `0x${"cd".repeat(32)}` as const;
const ACCOUNT_CALL = encodeFunctionData({
  abi: parseAbi(["function execute(address target, uint256 value, bytes data)"]),
  functionName: "execute", args: [TOKEN, 0n, encodeTransferCall(TO, 1_000_000n)],
});
const USER_OPERATION = {
  sender: FROM, nonce: 0n, initCode: "0x", callData: ACCOUNT_CALL,
  callGasLimit: 100_000n, verificationGasLimit: 100_000n, preVerificationGas: 21_000n,
  maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, paymasterAndData: "0x", signature: `0x${"11".repeat(64)}1b`,
} as const;
const OTHER_OPERATION = {
  ...USER_OPERATION, sender: STRANGER, nonce: 7n,
  paymasterAndData: `${OTHER_TOKEN}aabb`,
} as const;
// Independent ERC-4337 v0.6 vectors: keccak(abi.encode(keccak(pack(op)), EntryPoint, chainId)).
// pack(op) contains the ten static fields, with keccak(initCode/callData/paymasterAndData).
const USER_OP_HASH = "0x2ac91d149af37cee8593e37aac7efaecee8c7de747b42010ed5f9ac6c8a102ae" as const;
const OTHER_OP_HASH = "0xa4ba0bdc71d9a1c5b2ba2fddb4d9c58351d0fa58a763f6069992527d7dca9a46" as const;
const HANDLE_OPS_INPUT = encodeFunctionData({
  abi: entryPoint06Abi, functionName: "handleOps", args: [[USER_OPERATION], STRANGER],
});
const MULTI_OPS_INPUT = encodeFunctionData({
  abi: entryPoint06Abi, functionName: "handleOps", args: [[OTHER_OPERATION, USER_OPERATION], STRANGER],
});
const USER_OPERATION_EVENT_ABI = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
const BEFORE_EXECUTION_ABI = parseAbi(["event BeforeExecution()"]);

type Receipt = TransferReceipt;
type Log = Pick<Receipt["logs"][number], "address" | "topics" | "data">
  & Partial<Receipt["logs"][number]>;
type Block = ReceiptBlock;
interface ReaderOptions {
  chainId?: number;
  chainError?: Error;
  transaction?: Partial<ReceiptTransaction>;
  transactionError?: Error;
  receipt?: Omit<Partial<Receipt>, "logs"> & { logs?: readonly Log[] };
  receiptError?: Error;
  safe?: Block;
  canonical?: Block;
  blockError?: Error;
}

function logsBloom(logs: readonly Log[]): `0x${string}` {
  const bloom = new Uint8Array(256);
  for (const log of logs) {
    for (const value of [log.address, ...log.topics]) {
      const digest = keccak256(value);
      for (let index = 0; index < 3; index += 1) {
        const bit = Number.parseInt(digest.slice(2 + index * 4, 6 + index * 4), 16) & 2047;
        bloom[255 - (bit >> 3)] |= 1 << (bit & 7);
      }
    }
  }
  return `0x${Array.from(bloom, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function transferLog(opts: {
  address?: `0x${string}`; from?: `0x${string}`; to?: `0x${string}`; value?: bigint;
} = {}): Log {
  return {
    address: opts.address ?? TOKEN,
    topics: encodeEventTopics({
      abi: mockUsdcAbi, eventName: "Transfer", args: { from: opts.from ?? FROM, to: opts.to ?? TO },
    }) as `0x${string}`[],
    data: encodeAbiParameters([{ type: "uint256" }], [opts.value ?? 1_000_000n]),
  };
}

function beforeExecutionLog(): Log {
  return {
    address: ENTRY_POINT_V06,
    topics: encodeEventTopics({ abi: BEFORE_EXECUTION_ABI, eventName: "BeforeExecution" }) as `0x${string}`[],
    data: "0x",
  };
}

function userOperationEventLog(opts: {
  address?: `0x${string}`; hash?: `0x${string}`; sender?: `0x${string}`;
  paymaster?: `0x${string}`; nonce?: bigint; success?: boolean;
} = {}): Log {
  return {
    address: opts.address ?? ENTRY_POINT_V06,
    topics: encodeEventTopics({
      abi: USER_OPERATION_EVENT_ABI, eventName: "UserOperationEvent",
      args: { userOpHash: opts.hash ?? USER_OP_HASH, sender: opts.sender ?? FROM, paymaster: opts.paymaster ?? ZERO },
    }) as `0x${string}`[],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [opts.nonce ?? 0n, opts.success ?? true, 50_000n, 50_000n],
    ),
  };
}

function fakeReader(opts: ReaderOptions = {}): ReceiptReader {
  return {
    async getChainId() {
      if (opts.chainError) throw opts.chainError;
      return opts.chainId ?? SEPOLIA;
    },
    async getTransaction() {
      if (opts.transactionError) throw opts.transactionError;
      return {
        hash: HASH, blockHash: BLOCK_HASH, blockNumber: 42n, transactionIndex: 0,
        from: FROM, to: TOKEN, input: encodeTransferCall(TO, 1_000_000n),
        nonce: 0, value: 0n, gas: 100_000n, chainId: SEPOLIA, type: "eip1559",
        typeHex: "0x2",
        maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gasPrice: 2n, accessList: [],
        r: HASH, s: BLOCK_HASH, v: 0n, yParity: 0, ...opts.transaction,
      };
    },
    async getTransactionReceipt() {
      if (opts.receiptError) throw opts.receiptError;
      const logs = opts.receipt?.logs ?? [transferLog()];
      return {
        status: "success", transactionHash: HASH, blockHash: BLOCK_HASH, blockNumber: 42n,
        from: opts.transaction?.from ?? FROM,
        to: opts.transaction?.to === undefined ? TOKEN : opts.transaction.to,
        contractAddress: null, transactionIndex: opts.transaction?.transactionIndex ?? 0,
        type: opts.transaction?.type ?? "eip1559",
        gasUsed: 50_000n, cumulativeGasUsed: 50_000n, effectiveGasPrice: opts.transaction?.gasPrice ?? 2n,
        logsBloom: logsBloom(logs),
        ...opts.receipt,
        logs: logs.map((log, logIndex) => ({
          blockHash: BLOCK_HASH, blockNumber: 42n, transactionHash: HASH, removed: false,
          transactionIndex: opts.transaction?.transactionIndex ?? 0, logIndex, ...log,
        })),
      };
    },
    async getBlock(args) {
      if (opts.blockError) throw opts.blockError;
      return ("blockTag" in args ? opts.safe : opts.canonical) ?? { number: 42n, hash: BLOCK_HASH };
    },
  };
}

function rawSignatureReader(opts: {
  status?: "success" | "reverted";
  r?: string;
  s?: string;
  authorization?: { r: string; s: string };
  extraLogData?: `0x${string}`;
  omitV?: boolean;
  legacy?: boolean;
  v?: string;
} = {}): ReceiptReader {
  const knownType = opts.legacy ? "legacy" : opts.authorization ? "eip7702" : "eip1559";
  const type = opts.legacy ? "0x0" : opts.authorization ? "0x4" : "0x2";
  const logs: Log[] = opts.status === "reverted" ? [] : [
    transferLog(),
    ...(opts.extraLogData === undefined ? [] : [{ address: OTHER_TOKEN, topics: [OTHER_HASH], data: opts.extraLogData }]),
  ];
  const client = createPublicClient({
    transport: custom({
      async request({ method }) {
        if (method === "eth_chainId") return "0xaa36a7";
        if (method === "eth_getTransactionByHash") return {
          hash: HASH, blockHash: BLOCK_HASH, blockNumber: "0x2a", transactionIndex: "0x0",
          from: FROM, to: TOKEN, input: encodeTransferCall(TO, 1_000_000n),
          nonce: "0x0", value: "0x0", gas: "0x186a0", chainId: "0xaa36a7", type,
          maxFeePerGas: "0x2", maxPriorityFeePerGas: "0x1", gasPrice: "0x2", accessList: [],
          r: opts.r ?? "0x1", s: opts.s ?? "0xa",
          ...(opts.omitV ? {} : { v: opts.v ?? (opts.legacy ? "0x1546d71" : "0x0") }),
          ...(opts.legacy ? {} : { yParity: "0x0" }),
          ...(opts.authorization ? { authorizationList: [{
            address: STRANGER, chainId: "0xaa36a7", nonce: "0x7", yParity: "0x0",
            r: opts.authorization.r, s: opts.authorization.s,
          }] } : {}),
        };
        if (method === "eth_getTransactionReceipt") return {
          transactionHash: HASH, blockHash: BLOCK_HASH, blockNumber: "0x2a", transactionIndex: "0x0",
          from: FROM, to: TOKEN, contractAddress: null, type,
          status: opts.status === "reverted" ? "0x0" : "0x1",
          gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: "0x2", logsBloom: logsBloom(logs),
          logs: logs.map((log, index) => ({
            ...log, blockHash: BLOCK_HASH, blockNumber: "0x2a", transactionHash: HASH,
            transactionIndex: "0x0", logIndex: `0x${index.toString(16)}`, removed: false,
          })),
        };
        if (method === "eth_getBlockByNumber") return {
          number: "0x2a", hash: BLOCK_HASH, parentHash: OTHER_HASH, timestamp: "0x6553f100",
          baseFeePerGas: "0x1", difficulty: "0x0", extraData: "0x", gasLimit: "0x1c9c380",
          gasUsed: "0xc350", logsBloom: logsBloom(logs), miner: STRANGER,
          mixHash: OTHER_HASH, nonce: "0x0000000000000000", receiptsRoot: HASH,
          sha3Uncles: OTHER_HASH, size: "0x1", stateRoot: HASH,
          transactions: [HASH], transactionsRoot: HASH, uncles: [],
        };
        throw new Error("Unexpected synthetic RPC method");
      },
    }, { retryCount: 0 }),
  });
  return {
    getChainId: () => client.getChainId(),
    getTransaction: (args) => client.getTransaction(args),
    async getTransactionReceipt(args) {
      const receipt = await client.getTransactionReceipt(args);
      if (receipt.type !== knownType || receipt.contractAddress !== null) throw new Error("Unexpected synthetic receipt envelope");
      return { ...receipt, type: knownType, contractAddress: null };
    },
    getBlock: (args) => client.getBlock(args),
  };
}

function readers(opts: ReaderOptions = {}): readonly [ReceiptReader, ReceiptReader] {
  return [fakeReader(opts), fakeReader(opts)];
}

function bundleReaders(opts: ReaderOptions = {}): readonly [ReceiptReader, ReceiptReader] {
  return readers({
    ...opts,
    transaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: HANDLE_OPS_INPUT, ...opts.transaction },
    receipt: { logs: [beforeExecutionLog(), transferLog(), userOperationEventLog()], ...opts.receipt },
  });
}

const expected: ExpectedTransfer = {
  txHash: HASH, token: TOKEN, from: FROM, to: TO, units: 1_000_000n, chainId: SEPOLIA,
};
const expectedUserOperation: ExpectedTransfer = {
  ...expected, userOperation: { hash: USER_OP_HASH, sender: FROM, entryPoint: ENTRY_POINT_V06 },
};
const otherEvent = () => userOperationEventLog({
  hash: OTHER_OP_HASH, sender: STRANGER, nonce: 7n, paymaster: OTHER_TOKEN,
});

describe("verifyTransfer: independent sources and safe finality", () => {
  it("requires two independent reader objects, not a single source", async () => {
    const reader = fakeReader();
    await expect(verifyTransfer([reader] as unknown as readonly [ReceiptReader, ReceiptReader], expected))
      .resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer([reader, reader], expected)).resolves.toEqual({ status: "pending" });
  });

  it("normalizes hexadecimal case without weakening exact evidence", async () => {
    const original = fakeReader();
    const transaction = await original.getTransaction({ hash: HASH });
    const receipt = await original.getTransactionReceipt({ hash: HASH });
    const upper = (value: `0x${string}`) => `0x${value.slice(2).toUpperCase()}` as const;
    const second = fakeReader({
      transaction: { ...transaction, hash: upper(HASH), blockHash: upper(BLOCK_HASH), r: upper(HASH), s: upper(BLOCK_HASH) },
      receipt: {
        ...receipt, transactionHash: upper(HASH), blockHash: upper(BLOCK_HASH),
        logs: receipt.logs.map((log) => ({
          ...log, transactionHash: upper(HASH), blockHash: upper(BLOCK_HASH),
          topics: log.topics.map(upper), data: upper(log.data),
        })),
      },
      safe: { number: 42n, hash: upper(BLOCK_HASH) }, canonical: { number: 42n, hash: upper(BLOCK_HASH) },
    });
    await expect(verifyTransfer([original, second], expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it.each([
    ["chain", { chainError: new Error("unavailable") }],
    ["transaction", { transactionError: new Error("unavailable") }],
    ["receipt", { receiptError: new Error("unavailable") }],
    ["block", { blockError: new Error("unavailable") }],
    ["wrong chain", { chainId: 1 }],
  ] satisfies [string, ReaderOptions][])("keeps pending when either source has %s outage/divergence", async (_name, options) => {
    for (const pair of [[fakeReader(options), fakeReader()], [fakeReader(), fakeReader(options)]] as const) {
      await expect(verifyTransfer(pair, expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each([
    ["from", { from: STRANGER }], ["to", { to: STRANGER }], ["input", { input: "0x1234" }],
    ["nonce", { nonce: 1 }], ["value", { value: 1n }], ["gas", { gas: 100_001n }],
    ["gasPrice", { gasPrice: 3n }], ["fee cap", { maxFeePerGas: 3n }],
    ["tip", { maxPriorityFeePerGas: 2n }], ["type", { type: "legacy" }],
    ["chain", { chainId: 1 }], ["r", { r: OTHER_HASH }], ["s", { s: OTHER_HASH }],
    ["v", { v: 1n }], ["parity", { yParity: 1 }], ["index", { transactionIndex: 1 }],
    ["access list", { accessList: [{ address: TOKEN, storageKeys: [HASH] }] }],
    ["blob fee", { maxFeePerBlobGas: 1n }], ["blob hashes", { blobVersionedHashes: [OTHER_HASH] }],
    ["authorizations", { authorizationList: [{ address: STRANGER, chainId: SEPOLIA, nonce: 0, r: HASH, s: BLOCK_HASH, yParity: 0 }] }],
  ] satisfies [string, Partial<ReceiptTransaction>][])("compares the complete transaction: %s", async (_name, transaction) => {
    await expect(verifyTransfer([fakeReader(), fakeReader({ transaction })], expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["type hex", { typeHex: "0x1" }],
    ["missing type hex", { typeHex: undefined }],
    ["null type hex", { typeHex: null }],
    ["block timestamp", { blockTimestamp: 1_700_000_000n }],
  ] satisfies [string, Partial<ReceiptTransaction>][])("compares standard transaction metadata before success or direct revert: %s", async (_name, transaction) => {
    for (const status of ["success", "reverted"] as const) {
      const receipt = { status, logs: status === "success" ? [transferLog()] : [] };
      await expect(verifyTransfer([
        fakeReader({ receipt }), fakeReader({ receipt, transaction }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it("accepts agreed transaction timestamps without manufacturing optional receipt timestamps", async () => {
    const transaction = { blockTimestamp: 1_700_000_000n };
    await expect(verifyTransfer(readers({ transaction }), expected)).resolves.toMatchObject({ status: "confirmed" });
    await expect(verifyTransfer(readers({
      transaction, receipt: { blockTimestamp: transaction.blockTimestamp },
    }), expected)).resolves.toMatchObject({ status: "confirmed" });
  });

  it.each(["receipt", "log"] as const)("rejects a standard %s timestamp inconsistent with transaction metadata", async (location) => {
    const transaction = { blockTimestamp: 1_700_000_000n };
    const receipt = location === "receipt"
      ? { blockTimestamp: 1_700_000_001n }
      : { logs: [{ ...transferLog(), blockTimestamp: 1_700_000_001n }] };
    await expect(verifyTransfer(readers({ transaction, receipt }), expected)).resolves.toEqual({ status: "pending" });
  });

  it.each(["0x0", null] as const)("accepts agreed legacy type metadata without inventing a raw tag: %s", async (typeHex) => {
    await expect(verifyTransfer(readers({
      transaction: {
        type: "legacy", typeHex, v: 22_310_257n, yParity: undefined,
        maxFeePerGas: undefined, maxPriorityFeePerGas: undefined, accessList: undefined,
      },
    }), expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it.each([
    ["status", { status: "reverted" as const, logs: [] }],
    ["hash", { transactionHash: OTHER_HASH }],
    ["block number", { blockNumber: 43n }],
    ["block hash", { blockHash: OTHER_HASH }],
    ["extra unrelated log", { logs: [transferLog(), transferLog({ address: OTHER_TOKEN })] }],
    ["changed unrelated log", { logs: [transferLog(), transferLog({ address: OTHER_TOKEN, value: 2n })] }],
  ] satisfies [string, ReaderOptions["receipt"]][])("requires identical receipts including %s", async (_name, receipt) => {
    const baseline = "logs" in receipt && receipt.logs.length === 2
      ? fakeReader({ receipt: { logs: [transferLog(), transferLog({ address: OTHER_TOKEN })] } })
      : fakeReader();
    const second = fakeReader({ receipt });
    if (_name === "extra unrelated log") {
      await expect(verifyTransfer([fakeReader(), second], expected)).resolves.toEqual({ status: "pending" });
    } else {
      await expect(verifyTransfer([baseline, second], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each([
    ["from", { from: STRANGER }],
    ["to", { to: STRANGER }],
    ["contract address", { contractAddress: STRANGER }],
    ["transaction index", { transactionIndex: 1 }],
    ["type", { type: "legacy" }],
    ["gas used", { gasUsed: 49_000n }],
    ["cumulative gas", { cumulativeGasUsed: 100_000n }],
    ["effective gas price", { effectiveGasPrice: 1n }],
    ["logs bloom", { logsBloom: `0x${"11".repeat(256)}` }],
    ["blob gas used", { blobGasUsed: 131_072n }],
    ["blob gas price", { blobGasPrice: 1n }],
    ["state root", { root: HASH }],
    ["block timestamp", { blockTimestamp: 1_700_000_000n }],
  ] satisfies [string, Partial<TransferReceipt>][])("requires full standard receipt consensus for success and direct revert: %s", async (_name, changed) => {
    for (const status of ["success", "reverted"] as const) {
      const receipt = { status, logs: status === "success" ? [transferLog()] : [] };
      await expect(verifyTransfer([
        fakeReader({ receipt }), fakeReader({ receipt: { ...receipt, ...changed } }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each([
    ["blob gas used", { blobGasUsed: 131_072n }, { blobGasUsed: 262_144n }],
    ["blob gas price", { blobGasPrice: 1n }, { blobGasPrice: 2n }],
    ["state root", { root: HASH }, { root: OTHER_HASH }],
    ["block timestamp", { blockTimestamp: 1_700_000_000n }, { blockTimestamp: 1_700_000_001n }],
  ] satisfies [string, Partial<TransferReceipt>, Partial<TransferReceipt>][])("compares present optional %s and rejects one-sided absence", async (_name, original, changed) => {
    for (const status of ["success", "reverted"] as const) {
      const receipt = { status, logs: status === "success" ? [transferLog()] : [] };
      await expect(verifyTransfer(readers({ receipt: { ...receipt, ...original } }), expected))
        .resolves.toMatchObject({ status: status === "success" ? "confirmed" : "failed" });
      for (const second of [changed, {}]) {
        await expect(verifyTransfer([
          fakeReader({ receipt: { ...receipt, ...original } }),
          fakeReader({ receipt: { ...receipt, ...second } }),
        ], expected)).resolves.toEqual({ status: "pending" });
      }
    }
  });

  it("ignores non-Ethereum provider extensions when the normalized standard receipt agrees", async () => {
    const reader = (): ReceiptReader => ({
      ...fakeReader(),
      async getTransactionReceipt(args) {
        return { ...await fakeReader().getTransactionReceipt(args), providerExtension: Symbol() };
      },
    });
    await expect(verifyTransfer([reader(), reader()], expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it("compares standard log timestamps, including one-sided absence", async () => {
    const receipt = { blockTimestamp: 1_700_000_000n, logs: [{ ...transferLog(), blockTimestamp: 1_700_000_000n }] };
    await expect(verifyTransfer(readers({ receipt }), expected)).resolves.toMatchObject({ status: "confirmed" });
    for (const blockTimestamp of [undefined, 1_700_000_001n]) {
      await expect(verifyTransfer([
        fakeReader({ receipt }),
        fakeReader({ receipt: { ...receipt, logs: [{ ...transferLog(), blockTimestamp }] } }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it("rejects log timestamps inconsistent with the containing receipt even when sources agree", async () => {
    await expect(verifyTransfer(readers({
      receipt: {
        blockTimestamp: 1_700_000_000n,
        logs: [{ ...transferLog(), blockTimestamp: 1_700_000_001n }],
      },
    }), expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["safe behind receipt", { safe: { number: 41n, hash: OTHER_HASH } }],
    ["safe number disagreement", { safe: { number: 43n, hash: OTHER_HASH } }],
    ["safe hash disagreement", { safe: { number: 42n, hash: OTHER_HASH } }],
    ["missing safe number", { safe: { number: null, hash: BLOCK_HASH } }],
    ["missing safe hash", { safe: { number: 42n, hash: null } }],
    ["noncanonical inclusion", { canonical: { number: 42n, hash: OTHER_HASH } }],
    ["wrong canonical height", { canonical: { number: 43n, hash: BLOCK_HASH } }],
  ] satisfies [string, ReaderOptions][])("cannot settle with %s", async (_name, options) => {
    await expect(verifyTransfer([fakeReader(), fakeReader(options)], expected)).resolves.toEqual({ status: "pending" });
  });

  it("accepts a canonical inclusion strictly older than an agreed safe head", async () => {
    await expect(verifyTransfer(readers({ safe: { number: 50n, hash: OTHER_HASH } }), expected))
      .resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it.each(["address", "topics", "data", "order"] as const)("compares every unrelated log's %s", async (field) => {
    const unrelated: Log = { address: OTHER_TOKEN, topics: [HASH], data: "0x" };
    const first = fakeReader({ receipt: { logs: [transferLog(), unrelated] } });
    let logs: Log[] = [transferLog(), {
      ...unrelated,
      ...(field === "address" ? { address: STRANGER } : {}),
      ...(field === "topics" ? { topics: [OTHER_HASH] } : {}),
      ...(field === "data" ? { data: "0xab" as const } : {}),
    }];
    if (field === "order") logs = [unrelated, transferLog()];
    await expect(verifyTransfer([first, fakeReader({ receipt: { logs } })], expected))
      .resolves.toEqual({ status: "pending" });
  });

  it("does not accept log transaction indexes inconsistent with the containing transaction", async () => {
    await expect(verifyTransfer(readers({
      receipt: { logs: [{ ...transferLog(), transactionIndex: 1 }] },
    }), expected)).resolves.toEqual({ status: "pending" });
  });

  it.each(["success", "reverted"] as const)("waits for agreed safe heads before %s is terminal", async (status) => {
    const receipt = { status, logs: status === "success" ? [transferLog()] : [] };
    await expect(verifyTransfer(readers({ receipt, safe: { number: 41n, hash: OTHER_HASH } }), expected))
      .resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(readers({ receipt }), expected))
      .resolves.toMatchObject({ status: status === "success" ? "confirmed" : "failed" });
  });

  it("retains no pre-safe evidence when a receipt disappears or changes after a reorg", async () => {
    let phase: "young" | "missing" | "reorg" | "safe" = "young";
    const dynamicReader = (): ReceiptReader => ({
      ...fakeReader(),
      async getTransactionReceipt(args) {
        if (phase === "missing") throw Object.assign(new Error("missing"), { name: "TransactionReceiptNotFoundError" });
        return fakeReader({
          receipt: phase === "reorg" ? { status: "reverted", logs: [] } : undefined,
        }).getTransactionReceipt(args);
      },
      async getBlock(args) {
        if ("blockTag" in args && phase !== "safe") return { number: 41n, hash: OTHER_HASH };
        return { number: 42n, hash: BLOCK_HASH };
      },
    });
    const pair = [dynamicReader(), dynamicReader()] as const;
    for (const next of ["young", "missing", "reorg"] as const) {
      phase = next;
      await expect(verifyTransfer(pair, expected)).resolves.toEqual({ status: "pending" });
    }
    phase = "safe";
    await expect(verifyTransfer(pair, expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });
});

describe("verifyTransfer: malformed evidence never becomes terminal", () => {
  it.each([undefined, null, "unknown", 1])("requires explicit supported receipt status: %s", async (status) => {
    await expect(verifyTransfer(readers({ receipt: { status: status as Receipt["status"] } }), expected))
      .resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["missing from", { from: undefined }],
    ["missing to", { to: undefined }],
    ["missing contract address", { contractAddress: undefined }],
    ["missing transaction index", { transactionIndex: undefined }],
    ["missing type", { type: undefined }],
    ["missing gas used", { gasUsed: undefined }],
    ["missing cumulative gas", { cumulativeGasUsed: undefined }],
    ["missing effective gas price", { effectiveGasPrice: undefined }],
    ["missing logs bloom", { logsBloom: undefined }],
    ["wrong from", { from: STRANGER }],
    ["wrong to", { to: STRANGER }],
    ["unexpected created contract", { contractAddress: STRANGER }],
    ["wrong transaction index", { transactionIndex: 1 }],
    ["fractional transaction index", { transactionIndex: 0.5 }],
    ["wrong type", { type: "legacy" }],
    ["negative gas used", { gasUsed: -1n }],
    ["gas used above transaction limit", { gasUsed: 100_001n }],
    ["cumulative gas below transaction gas", { cumulativeGasUsed: 49_999n }],
    ["cumulative gas inconsistent with first transaction", { cumulativeGasUsed: 100_000n }],
    ["negative effective gas price", { effectiveGasPrice: -1n }],
    ["effective price differs from transaction", { effectiveGasPrice: 1n }],
    ["effective price exceeds fee cap", { effectiveGasPrice: 3n }],
    ["short logs bloom", { logsBloom: `0x${"00".repeat(255)}` }],
    ["long logs bloom", { logsBloom: `0x${"00".repeat(257)}` }],
    ["nonhex logs bloom", { logsBloom: `0x${"gg".repeat(256)}` }],
    ["negative blob gas", { blobGasUsed: -1n }],
    ["negative blob price", { blobGasPrice: -1n }],
    ["malformed state root", { root: "0x12" }],
    ["negative block timestamp", { blockTimestamp: -1n }],
  ] satisfies [string, Partial<TransferReceipt>][])("rejects incoherent standard receipt even when both sources repeat it: %s", async (_name, changed) => {
    for (const status of ["success", "reverted"] as const) {
      await expect(verifyTransfer(readers({
        receipt: { status, logs: status === "success" ? [transferLog()] : [], ...changed },
      }), expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each([
    ["transaction hash", { transaction: { hash: OTHER_HASH } }],
    ["receipt hash", { receipt: { transactionHash: OTHER_HASH } }],
    ["transaction block hash", { transaction: { blockHash: OTHER_HASH } }],
    ["transaction block number", { transaction: { blockNumber: 43n } }],
    ["unmined transaction", { transaction: { blockNumber: null } }],
    ["unmined receipt", { receipt: { blockHash: null as unknown as `0x${string}` } }],
    ["negative block", { receipt: { blockNumber: -1n } }],
    ["missing hash", { transaction: { hash: undefined } }],
    ["odd input", { transaction: { input: "0x1" } }],
    ["missing sender", { transaction: { from: undefined } }],
    ["missing nonce", { transaction: { nonce: undefined } }],
    ["missing gas", { transaction: { gas: undefined } }],
    ["missing signature", { transaction: { r: undefined } }],
    ["negative transaction timestamp", { transaction: { blockTimestamp: -1n } }],
    ["reverted receipt with logs", { receipt: { status: "reverted", logs: [transferLog()] } }],
  ] satisfies [string, ReaderOptions][])("keeps malformed %s pending even if both sources repeat it", async (_name, options) => {
    await expect(verifyTransfer(readers(options), expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["transactionHash", { transactionHash: OTHER_HASH }],
    ["blockHash", { blockHash: OTHER_HASH }],
    ["blockNumber", { blockNumber: 43n }],
    ["removed", { removed: true }],
    ["duplicate index", { logIndex: 0 }],
    ["missing index", { logIndex: undefined }],
    ["negative index", { logIndex: -1 }],
    ["fractional index", { logIndex: 1.5 }],
    ["missing transaction index", { transactionIndex: undefined }],
    ["negative block timestamp", { blockTimestamp: -1n }],
    ["invalid address", { address: "0x1234" as const }],
    ["invalid topic", { topics: ["0x12" as const] }],
    ["invalid data", { data: "0x1" as const }],
    ["too many topics", { topics: [HASH, HASH, HASH, HASH, HASH] }],
  ])("rejects malformed log %s", async (_name, override) => {
    const logs = [beforeExecutionLog(), { ...transferLog(), ...override }, userOperationEventLog()];
    await expect(verifyTransfer(bundleReaders({ receipt: { logs } }), expectedUserOperation))
      .resolves.toEqual({ status: "pending" });
  });

  it.each(["BeforeExecution topics", "BeforeExecution data", "UserOperationEvent topics", "UserOperationEvent data", "Transfer topics", "Transfer data"])(
    "rejects noncanonical %s",
    async (shape) => {
      const index = shape.startsWith("Before") ? 0 : shape.startsWith("Transfer") ? 1 : 2;
      const logs = [beforeExecutionLog(), transferLog(), userOperationEventLog()].map((log, i) => i !== index ? log : {
        ...log,
        ...(shape.endsWith("topics") ? { topics: [...log.topics, HASH] } : { data: `${log.data}${"00".repeat(32)}` as `0x${string}` }),
      });
      await expect(verifyTransfer(bundleReaders({ receipt: { logs } }), expectedUserOperation))
        .resolves.toEqual({ status: "pending" });
    },
  );

  it.each([
    ["no transfer", []],
    ["wrong token", [transferLog({ address: OTHER_TOKEN })]],
    ["wrong from", [transferLog({ from: STRANGER })]],
    ["wrong to", [transferLog({ to: STRANGER })]],
    ["wrong units", [transferLog({ value: 999_999n })]],
    ["duplicate exact transfer", [transferLog(), transferLog()]],
  ] satisfies [string, Log[]][])("keeps %s pending", async (_name, logs) => {
    await expect(verifyTransfer(readers({ receipt: { logs } }), expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    { from: STRANGER }, { to: STRANGER }, { input: "0x" as const }, { value: 1n },
  ])("cannot attribute an unrelated direct revert %#", async (transaction) => {
    await expect(verifyTransfer(readers({ transaction, receipt: { status: "reverted", logs: [] } }), expected))
      .resolves.toEqual({ status: "pending" });
  });
});

describe("verifyTransfer: complete canonical handleOps attribution", () => {
  it("confirms the literal target vector only inside its execution segment", async () => {
    await expect(verifyTransfer(bundleReaders(), expectedUserOperation))
      .resolves.toEqual({ status: "confirmed", blockNumber: 42n });
    await expect(verifyTransfer(bundleReaders({
      receipt: { logs: [beforeExecutionLog(), userOperationEventLog(), transferLog()] },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it("accepts a realistic two-operation bundle with a nonzero nonce and paymaster", async () => {
    const logs = [beforeExecutionLog(), transferLog({ from: STRANGER }), otherEvent(), transferLog(), userOperationEventLog()];
    await expect(verifyTransfer(bundleReaders({ transaction: { input: MULTI_OPS_INPUT }, receipt: { logs } }), expectedUserOperation))
      .resolves.toEqual({ status: "confirmed", blockNumber: 42n });
    await expect(verifyTransfer(bundleReaders({
      transaction: { input: MULTI_OPS_INPUT }, receipt: { logs },
    }), {
      ...expected, from: STRANGER,
      userOperation: { hash: OTHER_OP_HASH, sender: STRANGER, entryPoint: ENTRY_POINT_V06 },
    })).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it.each(["missing", "extra", "reordered", "nonce", "paymaster", "sender", "hash"] as const)(
    "requires events for all calldata operations: %s",
    async (shape) => {
      let first = otherEvent();
      if (shape === "nonce") first = userOperationEventLog({ hash: OTHER_OP_HASH, sender: STRANGER, nonce: 8n, paymaster: OTHER_TOKEN });
      if (shape === "paymaster") first = userOperationEventLog({ hash: OTHER_OP_HASH, sender: STRANGER, nonce: 7n });
      if (shape === "sender") first = userOperationEventLog({ hash: OTHER_OP_HASH, nonce: 7n, paymaster: OTHER_TOKEN });
      if (shape === "hash") first = userOperationEventLog({ hash: HASH, sender: STRANGER, nonce: 7n, paymaster: OTHER_TOKEN });
      let logs = [beforeExecutionLog(), first, transferLog(), userOperationEventLog()];
      if (shape === "missing") logs = [beforeExecutionLog(), transferLog(), userOperationEventLog()];
      if (shape === "extra") logs.push(otherEvent());
      if (shape === "reordered") logs = [beforeExecutionLog(), transferLog(), userOperationEventLog(), first];
      for (const success of [true, false]) {
        const evidence = logs.map((log) => log === logs[logs.length - 1] && shape !== "reordered" && shape !== "extra"
          ? userOperationEventLog({ success }) : log);
        await expect(verifyTransfer(bundleReaders({
          transaction: { input: MULTI_OPS_INPUT }, receipt: { logs: evidence },
        }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
      }
    },
  );

  it("does not collapse a missing preceding event into the target segment", async () => {
    const logs = [beforeExecutionLog(), transferLog(), userOperationEventLog()];
    await expect(verifyTransfer(bundleReaders({ transaction: { input: MULTI_OPS_INPUT }, receipt: { logs } }), expectedUserOperation))
      .resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(bundleReaders({
      transaction: { input: MULTI_OPS_INPUT },
      receipt: { logs: [{ ...beforeExecutionLog(), logIndex: 10 }, { ...transferLog(), logIndex: 11 }, { ...userOperationEventLog(), logIndex: 13 }] },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["selector only", "0x1fad948c"], ["trailing bytes", `${HANDLE_OPS_INPUT}00`],
    ["aggregated ops", "0x4b1d7cf5"], ["empty handleOps", encodeFunctionData({
      abi: entryPoint06Abi, functionName: "handleOps", args: [[], STRANGER],
    })],
  ])("rejects unsupported/malformed complete calldata: %s", async (_name, input) => {
    await expect(verifyTransfer(bundleReaders({ transaction: { input: input as `0x${string}` } }), expectedUserOperation))
      .resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["wrong entry point", { to: STRANGER }],
    ["absent target", { input: encodeFunctionData({
      abi: entryPoint06Abi, functionName: "handleOps", args: [[{ ...USER_OPERATION, nonce: 1n }], STRANGER],
    }) }],
    ["duplicate target", { input: encodeFunctionData({
      abi: entryPoint06Abi, functionName: "handleOps", args: [[USER_OPERATION, USER_OPERATION], STRANGER],
    }) }],
    ["malformed paymaster", { input: encodeFunctionData({
      abi: entryPoint06Abi, functionName: "handleOps", args: [[{ ...USER_OPERATION, paymasterAndData: "0x1234" }], STRANGER],
    }) }],
  ])("does not attribute %s", async (_name, transaction) => {
    await expect(verifyTransfer(bundleReaders({ transaction }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    [transferLog(), beforeExecutionLog(), userOperationEventLog()],
    [transferLog(), userOperationEventLog()],
    [beforeExecutionLog(), beforeExecutionLog(), transferLog(), userOperationEventLog()],
    [beforeExecutionLog(), transferLog(), userOperationEventLog(), userOperationEventLog()],
    [beforeExecutionLog(), transferLog(), userOperationEventLog({ address: STRANGER })],
    [beforeExecutionLog(), transferLog(), userOperationEventLog({ sender: STRANGER })],
    [beforeExecutionLog(), transferLog(), userOperationEventLog({ hash: HASH })],
    [beforeExecutionLog(), transferLog(), { ...otherEvent(), data: "0x" as const }, userOperationEventLog()],
  ])("rejects ambiguous execution boundaries %#", async (...logs) => {
    await expect(verifyTransfer(bundleReaders({ receipt: { logs } }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it("attributes an AA failure only after safe and complete matching bundle evidence", async () => {
    const logs = [beforeExecutionLog(), otherEvent(), userOperationEventLog({ success: false })];
    const options = { transaction: { input: MULTI_OPS_INPUT }, receipt: { logs } };
    await expect(verifyTransfer(bundleReaders({
      ...options, safe: { number: 41n, hash: OTHER_HASH },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(bundleReaders(options), expectedUserOperation))
      .resolves.toMatchObject({ status: "failed", failureEvidence: "user_operation" });
    await expect(verifyTransfer(bundleReaders({
      receipt: { status: "reverted", logs: [] },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });
});

describe("verifyTransfer: signature quantities through the real viem RPC formatters", () => {
  const paddedR = `0x${"0".repeat(63)}1` as const;
  const paddedS = `0x${"0".repeat(63)}a` as const;
  const paddedAuthorizationR = `0x${"0".repeat(63)}3` as const;
  const paddedAuthorizationS = `0x${"0".repeat(63)}4` as const;

  it.each(["success", "reverted"] as const)("accepts short and padded transaction scalars for attributed %s", async (status) => {
    const short = rawSignatureReader({ status });
    const padded = rawSignatureReader({ status, r: paddedR, s: paddedS });
    const formatted = await short.getTransaction({ hash: HASH });
    expect(formatted.r).toBe("0x1");
    expect(formatted.s).toBe("0xa");
    for (const pair of [[short, padded], [padded, short]] as const) {
      await expect(verifyTransfer(pair, expected))
        .resolves.toMatchObject(status === "success"
          ? { status: "confirmed", blockNumber: 42n }
          : { status: "failed", failureEvidence: "transaction" });
    }
  });

  it.each(["success", "reverted"] as const)("accepts short and padded EIP-7702 authorization scalars for attributed %s", async (status) => {
    const short = rawSignatureReader({
      status, r: HASH, s: BLOCK_HASH, authorization: { r: "0x3", s: "0x4" },
    });
    const padded = rawSignatureReader({
      status, r: HASH, s: BLOCK_HASH,
      authorization: { r: paddedAuthorizationR, s: paddedAuthorizationS },
    });
    const formatted = await short.getTransaction({ hash: HASH });
    expect(formatted.authorizationList?.[0].r).toBe("0x3");
    expect(formatted.authorizationList?.[0].s).toBe("0x4");
    for (const pair of [[short, padded], [padded, short]] as const) {
      await expect(verifyTransfer(pair, expected))
        .resolves.toMatchObject(status === "success"
          ? { status: "confirmed", blockNumber: 42n }
          : { status: "failed", failureEvidence: "transaction" });
    }
  });

  it.each(["transaction", "authorization"] as const)("rejects malformed or oversized %s scalars from both sources", async (location) => {
    for (const field of ["r", "s"] as const) {
      for (const scalar of ["", "0x", "0xgg", "-0x1", "1", " 0x1", `0x${"1".repeat(65)}`, `0x${"0".repeat(64)}1`]) {
        const options = location === "transaction"
          ? { r: HASH, s: BLOCK_HASH, [field]: scalar }
          : { r: HASH, s: BLOCK_HASH, authorization: { r: "0x3", s: "0x4", [field]: scalar } };
        for (const status of ["success", "reverted"] as const) {
          await expect(verifyTransfer([
            rawSignatureReader({ ...options, status }), rawSignatureReader({ ...options, status }),
          ], expected)).resolves.toEqual({ status: "pending" });
        }
      }
    }
  });

  it.each(["transaction", "authorization"] as const)("keeps genuinely divergent %s scalars pending", async (location) => {
    for (const field of ["r", "s"] as const) {
      for (const status of ["success", "reverted"] as const) {
        const left = location === "transaction"
          ? { r: paddedR, s: paddedS }
          : { r: HASH, s: BLOCK_HASH, authorization: { r: paddedAuthorizationR, s: paddedAuthorizationS } };
        const right = location === "transaction"
          ? { ...left, [field]: "0xb" }
          : { r: HASH, s: BLOCK_HASH, authorization: { r: paddedAuthorizationR, s: paddedAuthorizationS, [field]: "0xb" } };
        await expect(verifyTransfer([
          rawSignatureReader({ ...left, status }), rawSignatureReader({ ...right, status }),
        ], expected)).resolves.toEqual({ status: "pending" });
      }
    }
  });

  it("does not apply scalar normalization to receipt bytes", async () => {
    await expect(verifyTransfer([
      rawSignatureReader({ r: paddedR, s: paddedS, extraLogData: "0x01" }),
      rawSignatureReader({ r: paddedR, s: paddedS, extraLogData: "0x0001" }),
    ], expected)).resolves.toEqual({ status: "pending" });
  });

  it.each(["success", "reverted"] as const)("accepts typed transactions without deprecated v for attributed %s", async (status) => {
    for (const authorization of [undefined, { r: "0x3", s: "0x4" }]) {
      const options = { status, omitV: true, authorization };
      const first = rawSignatureReader(options);
      const second = rawSignatureReader({ ...options, r: paddedR, s: paddedS });
      const formatted = await first.getTransaction({ hash: HASH });
      expect(formatted.v).toBeUndefined();
      expect(formatted.yParity).toBe(0);
      await expect(verifyTransfer([first, second], expected))
        .resolves.toMatchObject(status === "success"
          ? { status: "confirmed", blockNumber: 42n }
          : { status: "failed", failureEvidence: "transaction" });
      await expect(verifyTransfer([
        first, rawSignatureReader({ status, authorization }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each(["success", "reverted"] as const)("legacy transactions require v even with an otherwise attributed %s receipt", async (status) => {
    await expect(verifyTransfer([
      rawSignatureReader({ status, legacy: true }), rawSignatureReader({ status, legacy: true }),
    ], expected)).resolves.toMatchObject(status === "success"
      ? { status: "confirmed", blockNumber: 42n }
      : { status: "failed", failureEvidence: "transaction" });
    const omitted = rawSignatureReader({ status, legacy: true, omitV: true });
    expect((await omitted.getTransaction({ hash: HASH })).v).toBeUndefined();
    await expect(verifyTransfer([
      omitted, rawSignatureReader({ status, legacy: true, omitV: true }),
    ], expected)).resolves.toEqual({ status: "pending" });
  });

  it.each(["success", "reverted"] as const)("rejects typed malformed v when supplied before attributed %s", async (status) => {
    await expect(verifyTransfer([
      rawSignatureReader({ status, v: "-1" }), rawSignatureReader({ status, v: "-1" }),
    ], expected)).resolves.toEqual({ status: "pending" });
  });
});
