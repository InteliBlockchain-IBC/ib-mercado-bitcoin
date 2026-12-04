import { describe, expect, it } from "vitest";
import { custom, encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, parseAbi } from "viem";
import { entryPoint06Abi } from "viem/account-abstraction";
import {
  ENTRY_POINT_V06, encodeTransferCall, mockUsdcAbi, verifyTransfer,
  createConfirmationClient,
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
      if ("blockTag" in args) return opts.safe ?? { number: 42n, hash: BLOCK_HASH };
      if (args.blockNumber === 42n) return opts.canonical ?? { number: 42n, hash: BLOCK_HASH };
      if (args.blockNumber === opts.safe?.number) return opts.safe;
      return { number: args.blockNumber, hash: OTHER_HASH };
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
  rpcTransaction?: Record<string, unknown>;
  rpcReceipt?: Record<string, unknown>;
  rpcLog?: Record<string, unknown>;
  rpcBlock?: Record<string, unknown>;
  rpcChainId?: unknown;
  rpcBlockAt?: { tag: string; fields: Record<string, unknown> };
  blockByHash?: boolean;
  safe?: Block;
  canonicalBlocks?: Record<string, Partial<Block> | null>;
  logs?: Log[];
} = {}): ReceiptReader {
  const type = opts.legacy ? "0x0" : opts.authorization ? "0x4" : "0x2";
  const logs: Log[] = opts.logs ?? (opts.status === "reverted" ? [] : [
    transferLog(),
    ...(opts.extraLogData === undefined ? [] : [{ address: OTHER_TOKEN, topics: [OTHER_HASH], data: opts.extraLogData }]),
  ]);
  const client = createConfirmationClient("https://synthetic.invalid", custom({
      async request({ method, params }) {
        if (method === "eth_chainId") return Object.hasOwn(opts, "rpcChainId") ? opts.rpcChainId : "0xaa36a7";
        if (method === "eth_getTransactionByHash") return {
          hash: HASH, blockHash: BLOCK_HASH, blockNumber: "0x2a", transactionIndex: "0x0",
          from: FROM, to: TOKEN, input: encodeTransferCall(TO, 1_000_000n),
          nonce: "0x0", value: "0x0", gas: "0x186a0", chainId: "0xaa36a7", type,
          maxFeePerGas: opts.legacy ? undefined : "0x2", maxPriorityFeePerGas: opts.legacy ? undefined : "0x1", gasPrice: "0x2", accessList: [],
          r: opts.r ?? "0x1", s: opts.s ?? "0xa",
          ...(opts.omitV ? {} : { v: opts.v ?? (opts.legacy ? "0x1546d71" : "0x0") }),
          ...(opts.legacy ? {} : { yParity: "0x0" }),
          ...(opts.authorization ? { authorizationList: [{
            address: STRANGER, chainId: "0xaa36a7", nonce: "0x7", yParity: "0x0",
            r: opts.authorization.r, s: opts.authorization.s,
          }] } : {}),
          ...opts.rpcTransaction,
        };
        if (method === "eth_getTransactionReceipt") return {
          transactionHash: HASH, blockHash: BLOCK_HASH, blockNumber: "0x2a", transactionIndex: "0x0",
          from: FROM, to: TOKEN, contractAddress: null, type,
          status: opts.status === "reverted" ? "0x0" : "0x1",
          gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: "0x2", logsBloom: logsBloom(logs),
          logs: logs.map((log, index) => ({
            ...log, blockHash: BLOCK_HASH, blockNumber: "0x2a", transactionHash: HASH,
            transactionIndex: "0x0", logIndex: `0x${index.toString(16)}`, removed: false,
            ...opts.rpcLog,
          })),
          ...opts.rpcReceipt,
        };
        if (method === "eth_getBlockByNumber" || method === "eth_getBlockByHash") {
          const tag = method === "eth_getBlockByHash" ? "0x2a" : (params as readonly string[])[0];
          const number = tag === "safe" ? opts.safe?.number ?? 42n : BigInt(tag);
          const canonical = opts.canonicalBlocks?.[String(number)];
          if (canonical === null) return null;
          const hash = canonical && Object.hasOwn(canonical, "hash") ? canonical.hash
            : number === 42n ? BLOCK_HASH : number === 50n ? OTHER_HASH : HASH;
          const height = canonical && Object.hasOwn(canonical, "number") ? canonical.number : number;
          return {
            number: height === null ? null : `0x${height!.toString(16)}`,
            hash: tag === "safe" ? opts.safe?.hash ?? hash : hash,
            parentHash: OTHER_HASH, timestamp: "0x6553f100",
            baseFeePerGas: "0x1", difficulty: "0x0", extraData: "0x", gasLimit: "0x1c9c380",
            gasUsed: "0xc350", logsBloom: logsBloom(logs), miner: STRANGER,
            mixHash: OTHER_HASH, nonce: "0x0000000000000000", receiptsRoot: HASH,
            sha3Uncles: OTHER_HASH, size: "0x1", stateRoot: HASH,
            transactions: [HASH], transactionsRoot: HASH, uncles: [],
            ...opts.rpcBlock,
            ...(opts.rpcBlockAt?.tag === tag ? opts.rpcBlockAt.fields : {}),
          };
        }
        throw new Error("Unexpected synthetic RPC method");
      },
    }, { retryCount: 0 }));
  return {
    getChainId: () => client.getChainId(),
    getTransaction: (args) => client.getTransaction(args),
    getTransactionReceipt: async (args) => await client.getTransactionReceipt(args) as TransferReceipt,
    getBlock: (args) => opts.blockByHash && "blockNumber" in args && args.blockNumber === 42n
      ? client.getBlock({ blockHash: BLOCK_HASH }) : client.getBlock(args),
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
    ["conflicting block timestamp", { blockTimestamp: 1_700_000_001n }],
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
    ["uncorroborated block timestamp", { blockTimestamp: 1_700_000_001n }],
  ] satisfies [string, Partial<TransferReceipt>][])("requires full standard receipt consensus for success and direct revert: %s", async (_name, changed) => {
    for (const status of ["success", "reverted"] as const) {
      const receipt = { status, logs: status === "success" ? [transferLog()] : [] };
      await expect(verifyTransfer([
        fakeReader({ receipt }), fakeReader({ receipt: { ...receipt, ...changed } }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each([
    ["block timestamp", { blockTimestamp: 1_700_000_000n }, { blockTimestamp: 1_700_000_001n }],
  ] satisfies [string, Partial<TransferReceipt>, Partial<TransferReceipt>][])("compares present optional %s and rejects uncorroborated absence", async (_name, original, changed) => {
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

  it("normalizes a log timestamp corroborated by both receipts", async () => {
    const receipt = { blockTimestamp: 1_700_000_000n, logs: [{ ...transferLog(), blockTimestamp: 1_700_000_000n }] };
    await expect(verifyTransfer([
      fakeReader({ receipt }),
      fakeReader({ receipt: { ...receipt, logs: [transferLog()] } }),
    ], expected)).resolves.toMatchObject({ status: "confirmed" });
    await expect(verifyTransfer([
      fakeReader({ receipt }),
      fakeReader({ receipt: { ...receipt, logs: [{ ...transferLog(), blockTimestamp: 1_700_000_001n }] } }),
    ], expected)).resolves.toEqual({ status: "pending" });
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
    ["safe head inconsistent with its canonical block", { safe: { number: 42n, hash: OTHER_HASH } }],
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
    ["missing transaction index", { transactionIndex: undefined }],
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

  it("holds a contradictory no-paymaster failure instead of refunding a visible transfer", async () => {
    await expect(verifyTransfer(bundleReaders({
      receipt: { logs: [beforeExecutionLog(), transferLog(), userOperationEventLog({ success: false })] },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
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

describe("verifyTransfer: raw receipt status through the real viem RPC formatter", () => {
  // JSON arrays can alias receiptStatuses keys through property-key coercion.
  // Keep these inputs raw, independent of the production normalization.
  const malformedStatuses: readonly unknown[] = [
    ["0x0"], ["0x1"], [["0x0"]], [["0x1"]], [], ["0x0", "0x1"],
    { status: "0x1" }, { toString: "0x1" },
    0, 1, false, true, null, undefined,
    "", "0x2", "0x00", "0x01", "success", "reverted", "unknown", "toString", "__proto__",
  ];

  it.each(["success", "reverted"] as const)(
    "requires a supported raw string from both sources for direct %s",
    async (status) => {
      const terminal = status === "success"
        ? { status: "confirmed", blockNumber: 42n }
        : { status: "failed", failureEvidence: "transaction" };
      const honest = rawSignatureReader({ status });
      await expect(verifyTransfer([
        honest, rawSignatureReader({ status, safe: { number: 41n, hash: OTHER_HASH } }),
      ], expected)).resolves.toEqual({ status: "pending" });
      await expect(verifyTransfer([honest, rawSignatureReader({ status })], expected))
        .resolves.toMatchObject(terminal);

      for (const rawStatus of malformedStatuses) {
        const malformed = rawSignatureReader({ status, rpcReceipt: { status: rawStatus } });
        for (const pair of [[honest, malformed], [malformed, honest]] as const) {
          await expect(verifyTransfer(pair, expected)).resolves.toEqual({ status: "pending" });
        }
      }
    },
  );

  it.each([true, false])(
    "does not settle a successful outer multi-op bundle with target success=%s using malformed raw status",
    async (success) => {
      const options = {
        // Literal hash vectors above identify both operations independently.
        logs: [
          beforeExecutionLog(), transferLog({ from: STRANGER }), otherEvent(),
          ...(success ? [transferLog()] : []), userOperationEventLog({ success }),
        ],
        rpcTransaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: MULTI_OPS_INPUT },
        rpcReceipt: { from: BUNDLER, to: ENTRY_POINT_V06 },
      };
      const honest = rawSignatureReader(options);
      await expect(verifyTransfer([
        honest, rawSignatureReader({ ...options, safe: { number: 41n, hash: OTHER_HASH } }),
      ], expectedUserOperation)).resolves.toEqual({ status: "pending" });
      await expect(verifyTransfer([honest, rawSignatureReader(options)], expectedUserOperation))
        .resolves.toMatchObject(success
          ? { status: "confirmed", blockNumber: 42n }
          : { status: "failed", failureEvidence: "user_operation" });

      for (const rawStatus of malformedStatuses) {
        const malformed = rawSignatureReader({
          ...options, rpcReceipt: { ...options.rpcReceipt, status: rawStatus },
        });
        for (const pair of [[honest, malformed], [malformed, honest]] as const) {
          await expect(verifyTransfer(pair, expectedUserOperation)).resolves.toEqual({ status: "pending" });
        }
      }
    },
  );
});

describe("verifyTransfer: signature quantities through the real viem RPC formatters", () => {
  const paddedR = `0x${"0".repeat(63)}1` as const;
  const paddedS = `0x${"0".repeat(63)}a` as const;
  const paddedAuthorizationR = `0x${"0".repeat(63)}3` as const;
  const paddedAuthorizationS = `0x${"0".repeat(63)}4` as const;

  it.each(["success", "reverted"] as const)("normalizes supported type bytes by value for direct %s", async (status) => {
    for (const type of ["0x0", "0x1", "0x2", "0x3", "0x4"] as const) {
      const legacy = type === "0x0";
      const options = {
        status, legacy,
        authorization: type === "0x4" ? { r: "0x3", s: "0x4" } : undefined,
        rpcTransaction: {
          type,
          ...(type === "0x1" ? { maxFeePerGas: undefined, maxPriorityFeePerGas: undefined } : {}),
          ...(type === "0x3" ? { maxFeePerBlobGas: "0x2", blobVersionedHashes: [HASH] } : {}),
        },
        rpcReceipt: {
          type,
          ...(type === "0x3" ? { blobGasUsed: "0x20000", blobGasPrice: "0x1" } : {}),
        },
      };
      const padded = `0x0${type.slice(2)}`;
      for (const location of ["receipt", "transaction", "both"] as const) {
        const equivalent = {
          ...options,
          rpcTransaction: { ...options.rpcTransaction, type: location === "receipt" ? type : padded },
          rpcReceipt: { ...options.rpcReceipt, type: location === "transaction" ? type : padded },
        };
        await expect(verifyTransfer([rawSignatureReader(options), rawSignatureReader(equivalent)], expected))
          .resolves.toMatchObject(status === "success"
            ? { status: "confirmed", blockNumber: 42n }
            : { status: "failed", failureEvidence: "transaction" });
      }
    }
  });

  it.each([true, false])("normalizes type bytes for real formatted AA success=%s", async (success) => {
    const logs = [beforeExecutionLog(), ...(success ? [transferLog()] : []), userOperationEventLog({ success })];
    const options = {
      logs,
      rpcTransaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: HANDLE_OPS_INPUT, type: "0x2" },
      rpcReceipt: { from: BUNDLER, to: ENTRY_POINT_V06, type: "0x02" },
    };
    await expect(verifyTransfer([
      rawSignatureReader(options),
      rawSignatureReader({ ...options, rpcTransaction: { ...options.rpcTransaction, type: "0x02" } }),
    ], expectedUserOperation)).resolves.toMatchObject(success
      ? { status: "confirmed", blockNumber: 42n }
      : { status: "failed", failureEvidence: "user_operation" });
    for (const type of [null, "", "0x", "0xgg", "2", "eip1559", "legacy", "0x0002", "0x05", "0x01", 2]) {
      for (const location of ["rpcTransaction", "rpcReceipt"] as const) {
        const invalid = { ...options, [location]: { ...options[location], type } };
        await expect(verifyTransfer([rawSignatureReader(invalid), rawSignatureReader(invalid)], expectedUserOperation))
          .resolves.toEqual({ status: "pending" });
      }
    }
  });

  it.each(["success", "reverted"] as const)("does not infer missing or invalid transaction types for %s", async (status) => {
    for (const type of [undefined, null, "", "0x", "0xgg", "2", "eip1559", "legacy", "0x0002", "0x05", "0x01", 2]) {
      const options = { status, rpcTransaction: { type } };
      await expect(verifyTransfer([rawSignatureReader(options), rawSignatureReader(options)], expected))
        .resolves.toEqual({ status: "pending" });
    }
    for (const type of [null, "", "0x", "0xgg", "2", "eip1559", "legacy", "0x0002", "0x05", "0x01", 2]) {
      const options = { status, rpcReceipt: { type } };
      await expect(verifyTransfer([rawSignatureReader(options), rawSignatureReader(options)], expected))
        .resolves.toEqual({ status: "pending" });
    }
    const sparse = rawSignatureReader({ status, rpcReceipt: { type: undefined } });
    expect((await sparse.getTransactionReceipt({ hash: HASH })).type).toBeUndefined();
    await expect(verifyTransfer([rawSignatureReader({ status }), sparse], expected))
      .resolves.toMatchObject({ status: status === "success" ? "confirmed" : "failed" });
  });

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
      ], expected)).resolves.toMatchObject(status === "success"
        ? { status: "confirmed", blockNumber: 42n }
        : { status: "failed", failureEvidence: "transaction" });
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

  it.each(["success", "reverted"] as const)("derives only absent receipt type/to for %s", async (status) => {
    const sparse = rawSignatureReader({ status, rpcReceipt: { to: undefined, type: undefined } });
    await expect(verifyTransfer([rawSignatureReader({ status }), sparse], expected))
      .resolves.toMatchObject({ status: status === "success" ? "confirmed" : "failed" });
    for (const rpcReceipt of [{ to: null }, { to: STRANGER }, { type: null }, { type: "0x0" }, { root: HASH }]) {
      await expect(verifyTransfer([
        rawSignatureReader({ status, rpcReceipt }), rawSignatureReader({ status, rpcReceipt }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });
  it.each([true, false])("derives absent receipt metadata for real formatted AA success=%s", async (success) => {
    const logs = [beforeExecutionLog(), ...(success ? [transferLog()] : []), userOperationEventLog({ success })];
    const options = {
      logs,
      rpcTransaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: HANDLE_OPS_INPUT },
      rpcReceipt: { from: BUNDLER, to: undefined, type: undefined },
    };
    await expect(verifyTransfer([rawSignatureReader(options), rawSignatureReader(options)], expectedUserOperation))
      .resolves.toMatchObject(success ? { status: "confirmed" } : { status: "failed", failureEvidence: "user_operation" });
    for (const changed of [{ to: null }, { type: null }, { root: HASH }]) {
      const invalid = { ...options, rpcReceipt: { ...options.rpcReceipt, ...changed } };
      await expect(verifyTransfer([rawSignatureReader(invalid), rawSignatureReader(invalid)], expectedUserOperation))
        .resolves.toEqual({ status: "pending" });
    }
  });
  it.each([
    { maxFeePerGas: "0x1" },
    { accessList: [{ address: TOKEN, storageKeys: [HASH] }] },
  ])("retains legacy contradictions discarded by default formatter: %j", async (rpcTransaction) => {
    for (const status of ["success", "reverted"] as const) {
      const options = { legacy: true, status, rpcTransaction };
      await expect(verifyTransfer([rawSignatureReader(options), rawSignatureReader(options)], expected))
        .resolves.toEqual({ status: "pending" });
    }
  });


  it.each(["success", "reverted"] as const)("normalizes the complete optional/derived provider inventory for %s", async (status) => {
    const rich = rawSignatureReader({
      status,
      rpcTransaction: { blockTimestamp: "0x6553f100" },
      rpcReceipt: { blockTimestamp: "0x6553f100", blobGasUsed: "0x0", blobGasPrice: "0x0" },
      rpcLog: { blockTimestamp: "0x6553f100" },
    });
    const sparse = rawSignatureReader({
      status, omitV: true,
      rpcTransaction: { gasPrice: undefined, blobVersionedHashes: [], authorizationList: [] },
      rpcReceipt: { contractAddress: undefined },
      rpcLog: { removed: undefined, blockTimestamp: null },
    });
    for (const pair of [[rich, sparse], [sparse, rich]] as const) {
      await expect(verifyTransfer(pair, expected)).resolves.toMatchObject(status === "success"
        ? { status: "confirmed", blockNumber: 42n }
        : { status: "failed", failureEvidence: "transaction" });
    }
  });

  it.each(["eip1559", "legacy"] as const)("normalizes omitted and present equivalent typeHex metadata: %s", async (type) => {
    const transaction: Partial<ReceiptTransaction> = type === "legacy"
      ? { type, v: 22_310_257n, yParity: undefined, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined }
      : {};
    for (const typeHex of [undefined, null]) {
      await expect(verifyTransfer([
        fakeReader({ transaction: { ...transaction, typeHex: type === "legacy" ? "0x0" : "0x2" } }),
        fakeReader({ transaction: { ...transaction, typeHex } }),
      ], expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
    }
  });

  it.each(["success", "reverted"] as const)("derives legacy metadata without equating conflicting signatures for %s", async (status) => {
    const first = rawSignatureReader({ status, legacy: true });
    const second = rawSignatureReader({ status, legacy: true, rpcTransaction: { chainId: undefined } });
    await expect(verifyTransfer([first, second], expected)).resolves.toMatchObject({
      status: status === "success" ? "confirmed" : "failed",
    });
    await expect(verifyTransfer([
      first, rawSignatureReader({ status, legacy: true, rpcTransaction: { chainId: "0x1" } }),
    ], expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["timestamp", { rpcTransaction: { blockTimestamp: "0x6553f101" } }],
    ["receipt timestamp", { rpcReceipt: { blockTimestamp: "0x6553f101" } }],
    ["log timestamp", { rpcLog: { blockTimestamp: "0x6553f101" } }],
    ["typed signature parity", { v: "0x1" }],
    ["nonempty access list", { rpcTransaction: { accessList: [{ address: TOKEN, storageKeys: [HASH] }] } }],
    ["nonempty blob hashes", { rpcTransaction: { blobVersionedHashes: [HASH] } }],
    ["nonzero blob receipt metadata", { rpcReceipt: { blobGasUsed: "0x20000" } }],
    ["missing required signature", { rpcTransaction: { r: undefined } }],
    ["missing typed chain", { rpcTransaction: { chainId: undefined } }],
    ["missing required access list", { rpcTransaction: { accessList: undefined } }],
    ["missing required recipient", { rpcTransaction: { to: undefined } }],
    ["typed null effective price", { rpcTransaction: { gasPrice: null } }],
    ["missing receipt status", { rpcReceipt: { status: undefined } }],
    ["missing receipt from", { rpcReceipt: { from: undefined } }],
    ["missing receipt logs", { rpcReceipt: { logs: undefined } }],
    ["missing receipt gas used", { rpcReceipt: { gasUsed: undefined } }],
    ["missing receipt cumulative gas", { rpcReceipt: { cumulativeGasUsed: undefined } }],
    ["missing receipt effective price", { rpcReceipt: { effectiveGasPrice: undefined } }],
    ["missing receipt transaction index", { rpcReceipt: { transactionIndex: undefined } }],
  ])("keeps conflicting or incomplete formatter evidence pending: %s", async (_name, options) => {
    await expect(verifyTransfer([rawSignatureReader(), rawSignatureReader(options)], expected))
      .resolves.toEqual({ status: "pending" });
  });

  it.each(["success", "reverted"] as const)("settles %s below different independently canonical safe policies", async (status) => {
    const pair = [
      rawSignatureReader({ status, safe: { number: 50n, hash: OTHER_HASH } }),
      rawSignatureReader({ status, safe: { number: 55n, hash: HASH } }),
    ] as const;
    await expect(verifyTransfer(pair, expected)).resolves.toMatchObject(status === "success"
      ? { status: "confirmed", blockNumber: 42n }
      : { status: "failed", failureEvidence: "transaction" });
    const canonicalCases: Record<string, Partial<ReceiptBlock> | null>[] = [
      { "50": { hash: BLOCK_HASH } },
      { "55": { hash: BLOCK_HASH } },
      { "42": { hash: OTHER_HASH } },
      { "50": null },
      { "50": { hash: null } },
      { "50": { number: 51n } },
    ];
    for (const canonicalBlocks of canonicalCases) {
      await expect(verifyTransfer([
        pair[0], rawSignatureReader({ status, safe: { number: 55n, hash: HASH }, canonicalBlocks }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
  });

  it.each([true, false])("uses a common checkpoint for AA success=%s without stale reorg evidence", async (success) => {
    const logs = [beforeExecutionLog(), ...(success ? [transferLog()] : []), userOperationEventLog({ success })];
    let missing = false;
    const source = (safe: Block): ReceiptReader => ({
      ...fakeReader({ safe, transaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: HANDLE_OPS_INPUT }, receipt: { logs } }),
      async getTransactionReceipt(args) {
        if (missing) throw new Error("Synthetic receipt disappeared");
        return fakeReader({ transaction: { from: BUNDLER, to: ENTRY_POINT_V06 }, receipt: { logs } }).getTransactionReceipt(args);
      },
    });
    const pair = [source({ number: 50n, hash: OTHER_HASH }), source({ number: 55n, hash: OTHER_HASH })] as const;
    await expect(verifyTransfer(pair, expectedUserOperation)).resolves.toMatchObject(success
      ? { status: "confirmed", blockNumber: 42n }
      : { status: "failed", failureEvidence: "user_operation" });
    missing = true;
    await expect(verifyTransfer(pair, expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it.each(["success", "reverted"] as const)("validates canonical timestamp metadata rather than provider placement for %s", async (status) => {
    for (const rpcBlock of [{ timestamp: undefined }, { timestamp: "0x6553f101" }]) {
      await expect(verifyTransfer([
        rawSignatureReader({ status }), rawSignatureReader({ status, rpcBlock }),
      ], expected)).resolves.toEqual({ status: "pending" });
    }
    await expect(verifyTransfer([
      rawSignatureReader({ status, rpcReceipt: { root: null } }), rawSignatureReader({ status }),
    ], expected)).resolves.toMatchObject({ status: status === "success" ? "confirmed" : "failed" });
  });

  it.each(["0x1", "0x3"] as const)("retains required signed fields for supported typed format %s", async (type) => {
    const rpcTransaction = type === "0x3"
      ? { type, maxFeePerBlobGas: "0x2", blobVersionedHashes: [HASH] }
      : { type, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined };
    const rpcReceipt = type === "0x3"
      ? { type, blobGasUsed: "0x20000", blobGasPrice: "0x1" }
      : { type };
    for (const status of ["success", "reverted"] as const) {
      const first = rawSignatureReader({ status, rpcTransaction, rpcReceipt });
      const second = rawSignatureReader({ status, omitV: true, rpcTransaction, rpcReceipt });
      await expect(verifyTransfer([first, second], expected)).resolves.toMatchObject({
        status: status === "success" ? "confirmed" : "failed",
      });
      const incomplete = { status, rpcTransaction: { ...rpcTransaction, accessList: undefined }, rpcReceipt };
      await expect(verifyTransfer([rawSignatureReader(incomplete), rawSignatureReader(incomplete)], expected))
        .resolves.toEqual({ status: "pending" });
    }
  });

  it("preserves all-operation attribution when a non-target failed operation has contradictory logs", async () => {
    const input = encodeFunctionData({
      abi: entryPoint06Abi, functionName: "handleOps", args: [[USER_OPERATION, OTHER_OPERATION], STRANGER],
    });
    await expect(verifyTransfer(bundleReaders({
      transaction: { input },
      receipt: { logs: [
        beforeExecutionLog(), transferLog(), userOperationEventLog({ success: false }),
        transferLog({ from: STRANGER }), otherEvent(),
      ] },
    }), {
      ...expected, from: STRANGER,
      userOperation: { hash: OTHER_OP_HASH, sender: STRANGER, entryPoint: ENTRY_POINT_V06 },
    })).resolves.toEqual({ status: "pending" });
  });
});

describe("verifyTransfer: raw numeric evidence before viem coercion", () => {
  type Options = NonNullable<Parameters<typeof rawSignatureReader>[0]>;
  // Independent wire inventory, not derived from the production validator.
  const transactionQuantities = {
    blockNumber: "0x2a", transactionIndex: "0x0", blockTimestamp: "0x6553f100",
    chainId: "0xaa36a7", gas: "0x186a0", gasPrice: "0x2", maxFeePerGas: "0x2",
    maxPriorityFeePerGas: "0x1", maxFeePerBlobGas: "0x0", nonce: "0x0",
    value: "0x0", v: "0x0", yParity: "0x0",
  };
  const receiptQuantities = {
    blockNumber: "0x2a", transactionIndex: "0x0", blockTimestamp: "0x6553f100",
    cumulativeGasUsed: "0xc350", effectiveGasPrice: "0x2", gasUsed: "0xc350",
    blobGasPrice: "0x0", blobGasUsed: "0x0",
  };
  const logQuantities = {
    blockNumber: "0x2a", blockTimestamp: "0x6553f100", logIndex: "0x0", transactionIndex: "0x0",
  };
  const blockQuantities = {
    number: "0x2a", timestamp: "0x6553f100", baseFeePerGas: "0x1", blobGasUsed: "0x0",
    difficulty: "0x0", excessBlobGas: "0x0", gasLimit: "0x1c9c380", gasUsed: "0xc350",
    size: "0x1", totalDifficulty: "0x0",
  };
  function malformed(value: string): unknown[] {
    return [[value], [[value]], { value }, { toString: value }, true, false, 0, 1,
      BigInt(value).toString(), ` ${value}`, `${value} `, "", "0x", "0xgg", "-0x1", "1e0"];
  }
  const scenarios = [
    { name: "direct success", status: "success", target: expected, terminal: { status: "confirmed", blockNumber: 42n } },
    { name: "direct revert", status: "reverted", target: expected, terminal: { status: "failed", failureEvidence: "transaction" } },
    { name: "AA target success", success: true, target: expectedUserOperation, terminal: { status: "confirmed", blockNumber: 42n } },
    { name: "AA target failure", success: false, target: expectedUserOperation, terminal: { status: "failed", failureEvidence: "user_operation" } },
  ] as const;
  type NumericCase = { scenario: (typeof scenarios)[number]; name: string; location: "rpcChainId" | "rpcTransaction" | "rpcReceipt" | "rpcLog" | "rpcBlock"; field: string; quantity: string };
  // Split the Cartesian matrix by field: every wire value and source ordering
  // still runs, without charging thousands of AA verifications to one unit deadline.
  const numericCases: NumericCase[] = [];
  for (const scenario of scenarios) {
    numericCases.push({ scenario, name: scenario.name, location: "rpcChainId", field: "chainId", quantity: "0xaa36a7" });
    for (const [location, quantities] of [
      ["rpcTransaction", transactionQuantities], ["rpcReceipt", receiptQuantities],
      ...("status" in scenario && scenario.status === "reverted" ? [] : [["rpcLog", logQuantities]] as const),
      ["rpcBlock", blockQuantities],
    ] as const) {
      for (const [field, quantity] of Object.entries(quantities)) {
        numericCases.push({ scenario, name: scenario.name, location, field, quantity });
      }
    }
  }

  it.each(numericCases)("never corroborates malformed raw $location $field for $name in either source position", async ({ scenario, location, field, quantity }) => {
    const base: Options = "status" in scenario ? { status: scenario.status } : {
      logs: [beforeExecutionLog(), transferLog({ from: STRANGER }), otherEvent(),
        ...(scenario.success ? [transferLog()] : []), userOperationEventLog({ success: scenario.success })],
      rpcTransaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: MULTI_OPS_INPUT },
      rpcReceipt: { from: BUNDLER, to: ENTRY_POINT_V06 },
    };
    const honest = rawSignatureReader(base);
    await expect(verifyTransfer([honest, rawSignatureReader(base)], scenario.target))
      .resolves.toMatchObject(scenario.terminal);
    const values = location === "rpcChainId" ? [...malformed(quantity), null, undefined]
      : location === "rpcBlock" ? malformed(quantity)
      : [...malformed(quantity), ...(field === "blockTimestamp" ? [] : [null])];
    for (const value of values) {
      const options: Options = location === "rpcChainId" ? { rpcChainId: value } : {
        [location]: { ...(base[location] as Record<string, unknown> | undefined), [field]: value },
      };
      const bad = rawSignatureReader({ ...base, ...options });
      for (const pair of [[honest, bad], [bad, honest]] as const) {
        await expect(verifyTransfer(pair, scenario.target), `${location}.${field}`).resolves.toEqual({ status: "pending" });
      }
    }
  });

  it.each(scenarios)("does not discard contradictory authorization v for $name", async (scenario) => {
    const base: Options = {
      authorization: { r: "0x3", s: "0x4" },
      ...("status" in scenario ? { status: scenario.status } : {
        logs: [beforeExecutionLog(), transferLog({ from: STRANGER }), otherEvent(),
          ...(scenario.success ? [transferLog()] : []), userOperationEventLog({ success: scenario.success })],
        rpcTransaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: MULTI_OPS_INPUT },
        rpcReceipt: { from: BUNDLER, to: ENTRY_POINT_V06 },
      }),
    };
    const honest = rawSignatureReader(base);
    for (const v of ["0x0", "0x1b"]) {
      const equivalent = rawSignatureReader({ ...base, rpcTransaction: { ...base.rpcTransaction, authorizationList: [{
        address: STRANGER, chainId: "0xaa36a7", nonce: "0x7", r: "0x3", s: "0x4", yParity: "0x0", v,
      }] } });
      await expect(verifyTransfer([honest, equivalent], scenario.target)).resolves.toMatchObject(scenario.terminal);
    }
    for (const v of ["0x1", "0x1c", "0x2", "0x23"]) {
      const contradictory = rawSignatureReader({ ...base, rpcTransaction: { ...base.rpcTransaction, authorizationList: [{
        address: STRANGER, chainId: "0xaa36a7", nonce: "0x7", r: "0x3", s: "0x4", yParity: "0x0", v,
      }] } });
      for (const pair of [[honest, contradictory], [contradictory, honest]] as const) {
        await expect(verifyTransfer(pair, scenario.target)).resolves.toEqual({ status: "pending" });
      }
    }
  });

  it.each(scenarios)("guards every raw authorization quantity for $name", async (scenario) => {
    const base: Options = {
      authorization: { r: "0x3", s: "0x4" },
      ...("status" in scenario ? { status: scenario.status } : {
        logs: [beforeExecutionLog(), transferLog({ from: STRANGER }), otherEvent(),
          ...(scenario.success ? [transferLog()] : []), userOperationEventLog({ success: scenario.success })],
        rpcTransaction: { from: BUNDLER, to: ENTRY_POINT_V06, input: MULTI_OPS_INPUT },
        rpcReceipt: { from: BUNDLER, to: ENTRY_POINT_V06 },
      }),
    };
    const honest = rawSignatureReader(base);
    await expect(verifyTransfer([honest, rawSignatureReader(base)], scenario.target))
      .resolves.toMatchObject(scenario.terminal);
    for (const [field, quantity] of Object.entries({ chainId: "0xaa36a7", nonce: "0x7", yParity: "0x0", v: "0x0" })) {
      for (const value of [...malformed(quantity), null]) {
        const bad = rawSignatureReader({ ...base, rpcTransaction: { ...base.rpcTransaction, authorizationList: [{
          address: STRANGER, chainId: "0xaa36a7", nonce: "0x7", r: "0x3", s: "0x4", yParity: "0x0", [field]: value,
        }] } });
        for (const pair of [[honest, bad], [bad, honest]] as const) {
          await expect(verifyTransfer(pair, scenario.target), field).resolves.toEqual({ status: "pending" });
        }
      }
    }
  });

  it.each(["safe", "0x2a", "0x32", "0x37", "byHash"])("guards the %s block path, including an independently fetched common checkpoint", async (tag) => {
    const left: Options = { safe: { number: 50n, hash: OTHER_HASH } };
    const right: Options = { safe: { number: 55n, hash: HASH } };
    await expect(verifyTransfer([rawSignatureReader(left), rawSignatureReader(right)], expected))
      .resolves.toEqual({ status: "confirmed", blockNumber: 42n });
    for (const source of [0, 1]) {
      // 0x32 is the left numbered safe head and the right common checkpoint;
      // 0x37 is the right numbered safe head.
      if (tag === "0x37" && source === 0) continue;
      for (const [field, quantity] of Object.entries(blockQuantities)) {
        for (const value of malformed(quantity)) {
          const options = [left, right].map((base, index) => ({
            ...base,
            ...(index === source ? {
              blockByHash: tag === "byHash",
              rpcBlockAt: { tag: tag === "byHash" ? "0x2a" : tag, fields: { [field]: value } },
            } : {}),
          }));
          await expect(verifyTransfer([rawSignatureReader(options[0]), rawSignatureReader(options[1])], expected), `${tag}.${field}.${source}`)
            .resolves.toEqual({ status: "pending" });
        }
      }
    }
  });

  it.each(["success", "reverted"] as const)("rejects malformed fields even when viem discards legacy fee/parity evidence for %s", async (status) => {
    const base = { status, legacy: true };
    for (const field of ["maxFeePerGas", "maxPriorityFeePerGas", "maxFeePerBlobGas", "yParity"]) {
      for (const value of malformed("0x0")) {
        const bad = rawSignatureReader({ ...base, rpcTransaction: { [field]: value } });
        for (const pair of [[rawSignatureReader(base), bad], [bad, rawSignatureReader(base)]] as const) {
          await expect(verifyTransfer(pair, expected), field).resolves.toEqual({ status: "pending" });
        }
      }
    }
  });

  it("retains valid optional absences, null timestamps and equivalent padded quantities", async () => {
    const sparse = rawSignatureReader({ omitV: true,
      rpcTransaction: { gasPrice: undefined, blockTimestamp: null },
      rpcReceipt: { blockTimestamp: null, type: undefined }, rpcLog: { blockTimestamp: null },
      rpcBlock: { baseFeePerGas: null, totalDifficulty: null, blobGasUsed: null, excessBlobGas: null },
    });
    const padded = rawSignatureReader({
      rpcTransaction: { type: "0x02", nonce: "0x00", value: "0x00", yParity: "0x00", gas: "0x0186A0" },
      rpcReceipt: { type: "0x02", gasUsed: "0x0c350", cumulativeGasUsed: "0x0C350", transactionIndex: "0x00" },
      rpcLog: { logIndex: "0x00", transactionIndex: "0x00" }, rpcBlock: { number: "0x02a" },
    });
    await expect(verifyTransfer([sparse, padded], expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });
});
