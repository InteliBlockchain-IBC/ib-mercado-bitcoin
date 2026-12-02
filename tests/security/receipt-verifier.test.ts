import { describe, expect, it } from "vitest";
import { TransactionReceiptNotFoundError, encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, parseAbi } from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import { ENTRY_POINT_V06, mockUsdcAbi, verifyTransfer, type ExpectedTransfer, type ReceiptReader } from "../../src/lib/chain/index.ts";

const SEPOLIA = 11155111;
const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const OTHER_TOKEN = "0x9999999999999999999999999999999999999999" as const;
const FROM = "0x2222222222222222222222222222222222222222" as const;
const TO = "0x3333333333333333333333333333333333333333" as const;
const STRANGER = "0x4444444444444444444444444444444444444444" as const;
const HASH = `0x${"ab".repeat(32)}` as const;
const BLOCK_HASH = `0x${"ef".repeat(32)}` as const;
const USER_OPERATION = {
  sender: FROM, nonce: 0n, initCode: "0x", callData: "0x1234",
  callGasLimit: 100_000n, verificationGasLimit: 100_000n, preVerificationGas: 21_000n,
  maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, paymasterAndData: "0x", signature: "0x1234",
} as const;
const USER_OP_HASH = getUserOperationHash({
  chainId: SEPOLIA, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6",
  userOperation: USER_OPERATION,
});
const HANDLE_OPS_INPUT = encodeFunctionData({
  abi: entryPoint06Abi, functionName: "handleOps", args: [[USER_OPERATION], STRANGER],
});
const HANDLE_AGGREGATED_OPS_INPUT = "0x4b1d7cf5" as const;

interface Receipt {
  status: "success" | "reverted";
  transactionHash: `0x${string}`;
  blockHash: `0x${string}`;
  blockNumber: bigint;
  logs: readonly {
    address: `0x${string}`; topics: readonly `0x${string}`[]; data: `0x${string}`;
    blockHash?: `0x${string}`; blockNumber?: bigint; logIndex?: number;
    transactionHash?: `0x${string}`; removed?: boolean;
  }[];
}

type Log = Receipt["logs"][number];

function transferLog(opts: {
  address?: `0x${string}`;
  from?: `0x${string}`;
  to?: `0x${string}`;
  value?: bigint;
}): Log {
  const topics = encodeEventTopics({
    abi: mockUsdcAbi,
    eventName: "Transfer",
    args: { from: opts.from ?? FROM, to: opts.to ?? TO },
  }) as `0x${string}`[];
  return {
    address: opts.address ?? TOKEN,
    topics,
    data: encodeAbiParameters([{ type: "uint256" }], [opts.value ?? 1_000_000n]),
  };
}

const USER_OPERATION_EVENT_ABI = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
const BEFORE_EXECUTION_ABI = parseAbi(["event BeforeExecution()"]);

function beforeExecutionLog(): Log {
  return {
    address: ENTRY_POINT_V06,
    topics: encodeEventTopics({
      abi: BEFORE_EXECUTION_ABI,
      eventName: "BeforeExecution",
    }) as `0x${string}`[],
    data: "0x",
  };
}

function userOperationEventLog(opts: {
  address?: `0x${string}`;
  hash?: `0x${string}`;
  sender?: `0x${string}`;
  success?: boolean;
} = {}): Log {
  return {
    address: opts.address ?? ENTRY_POINT_V06,
    topics: encodeEventTopics({
      abi: USER_OPERATION_EVENT_ABI,
      eventName: "UserOperationEvent",
      args: {
        userOpHash: opts.hash ?? USER_OP_HASH,
        sender: opts.sender ?? FROM,
        paymaster: getAddress(`0x${"0".repeat(40)}`),
      },
    }) as `0x${string}`[],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [0n, opts.success ?? true, 0n, 0n],
    ),
  };
}

function fakeReader(opts: {
  chainId?: number;
  transaction?: Partial<{
    hash: `0x${string}`; blockHash: `0x${string}`; blockNumber: bigint;
    to: `0x${string}` | null; input: `0x${string}`;
  }>;
  transactionError?: unknown;
  receipt?: Partial<Receipt>;
  error?: unknown;
  onReceipt?: () => void;
}): ReceiptReader {
  const reader = {
    async getChainId() {
      return opts.chainId ?? SEPOLIA;
    },
    async getTransaction() {
      if (opts.transactionError) throw opts.transactionError;
      return {
        hash: HASH, blockHash: BLOCK_HASH, blockNumber: 42n,
        to: ENTRY_POINT_V06, input: HANDLE_OPS_INPUT, ...opts.transaction,
      };
    },
    async getTransactionReceipt() {
      opts.onReceipt?.();
      if (opts.error) throw opts.error;
      return {
        status: "success" as const, transactionHash: HASH, blockHash: BLOCK_HASH, blockNumber: 42n,
        ...opts.receipt,
        logs: (opts.receipt?.logs ?? []).map((log, logIndex) => ({
          blockHash: BLOCK_HASH, blockNumber: 42n, transactionHash: HASH, removed: false,
          logIndex, ...log,
        })),
      };
    },
  };
  return reader;
}

const expected: ExpectedTransfer = {
  txHash: HASH,
  token: TOKEN,
  from: FROM,
  to: TO,
  units: 1_000_000n,
  chainId: SEPOLIA,
};
const expectedUserOperation: ExpectedTransfer = {
  ...expected,
  userOperation: {
    hash: USER_OP_HASH,
    sender: FROM,
    entryPoint: ENTRY_POINT_V06,
  },
};

describe("verifyTransfer: RPC coherence", () => {
  const logs = () => [beforeExecutionLog(), transferLog({}), userOperationEventLog()];
  it("a reverted receipt cannot contain emitted logs", async () => {
    await expect(verifyTransfer(fakeReader({
      receipt: { status: "reverted", logs: [transferLog({})] },
    }), expected)).resolves.toEqual({ status: "pending" });
  });

  it("an unrelated log cannot contain more than four EVM topics", async () => {
    const impossibleLog = { ...transferLog({ address: OTHER_TOKEN }), topics: [HASH, HASH, HASH, HASH, HASH] };
    await expect(verifyTransfer(fakeReader({
      receipt: { logs: [impossibleLog, transferLog({})] },
    }), expected)).resolves.toEqual({ status: "pending" });
  });

  it("reordered logs retaining inconsistent logIndex remain pending", async () => {
    const reordered = [
      { ...beforeExecutionLog(), logIndex: 0 },
      { ...transferLog({}), logIndex: 2 },
      { ...userOperationEventLog(), logIndex: 1 },
    ];
    await expect(verifyTransfer(fakeReader({ receipt: { logs: reordered } }), expectedUserOperation))
      .resolves.toEqual({ status: "pending" });
  });

  it("a missing log between two handleOps segments cannot reattribute the earlier transfer", async () => {
    const otherOperation = { ...USER_OPERATION, sender: STRANGER };
    const input = encodeFunctionData({
      abi: entryPoint06Abi,
      functionName: "handleOps",
      args: [[otherOperation, USER_OPERATION], STRANGER],
    });
    const incompleteLogs = [
      { ...beforeExecutionLog(), logIndex: 10 },
      { ...transferLog({}), logIndex: 11 },
      // The omitted otherOperation event would have logIndex 12.
      { ...userOperationEventLog(), logIndex: 13 },
    ];
    await expect(verifyTransfer(fakeReader({
      transaction: { input },
      receipt: { logs: incompleteLogs },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it.each([true, false])("unknown receipt status cannot settle (operation success=%s)", async (success) => {
    const reader = fakeReader({
      receipt: {
        status: "unknown" as Receipt["status"],
        logs: [beforeExecutionLog(), transferLog({}), userOperationEventLog({ success })],
      },
    });
    await expect(verifyTransfer(reader, expectedUserOperation)).resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["transaction hash", { transaction: { hash: BLOCK_HASH } }],
    ["receipt hash", { receipt: { transactionHash: BLOCK_HASH } }],
    ["transaction block hash", { transaction: { blockHash: HASH } }],
    ["transaction block number", { transaction: { blockNumber: 43n } }],
    ["unmined transaction", { transaction: { blockNumber: null as unknown as bigint } }],
    ["unmined receipt", { receipt: { blockHash: null as unknown as `0x${string}` } }],
    ["negative receipt block", { receipt: { blockNumber: -1n } }],
    ["missing transaction hash", { transaction: { hash: undefined } }],
    ["invalid transaction input", { transaction: { input: "0x1" as const } }],
  ] satisfies [string, Parameters<typeof fakeReader>[0]][])("%s mismatch/invalidity remains pending", async (_name, override) => {
    const reader = fakeReader({ ...override, receipt: { logs: logs(), ...("receipt" in override ? override.receipt : {}) } });
    await expect(verifyTransfer(reader, expectedUserOperation)).resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["transactionHash", { transactionHash: BLOCK_HASH }],
    ["blockHash", { blockHash: HASH }],
    ["blockNumber", { blockNumber: 43n }],
    ["removed", { removed: true }],
    ["duplicate logIndex", { logIndex: 0 }],
    ["negative logIndex", { logIndex: -1 }],
    ["fractional logIndex", { logIndex: 1.5 }],
    ["invalid address", { address: "0x1234" as const }],
    ["invalid topic", { topics: ["0x12" as const] }],
    ["invalid data", { data: "0x1" as const }],
  ])("log %s mismatch/invalidity remains pending", async (_name, override) => {
    const reader = fakeReader({
      receipt: { logs: [beforeExecutionLog(), { ...transferLog({}), ...override }, userOperationEventLog()] },
    });
    await expect(verifyTransfer(reader, expectedUserOperation)).resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([true, false])("handleOps without expected operation cannot settle (success=%s)", async (success) => {
    const input = encodeFunctionData({
      abi: entryPoint06Abi, functionName: "handleOps",
      args: [[{ ...USER_OPERATION, nonce: 1n }], STRANGER],
    });
    const reader = fakeReader({
      transaction: { input },
      receipt: { logs: [beforeExecutionLog(), transferLog({}), userOperationEventLog({ success })] },
    });
    await expect(verifyTransfer(reader, expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it.each([["selector only", "0x1fad948c"], ["trailing bytes", `${HANDLE_OPS_INPUT}00`]])("noncanonical handleOps stays pending: %s", async (_shape, input) => {
    await expect(verifyTransfer(fakeReader({
      transaction: { input: input as `0x${string}` }, receipt: { logs: logs() },
    }), expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it.each(["BeforeExecution topics", "BeforeExecution data", "UserOperationEvent topics", "UserOperationEvent data", "Transfer topics", "Transfer data"])(
    "noncanonical %s cannot become terminal evidence",
    async (shape) => {
      const index = shape.startsWith("Before") ? 0 : shape.startsWith("Transfer") ? 1 : 2;
      const malformed = logs().map((log, i) => i !== index ? log : {
        ...log,
        ...(shape.endsWith("topics") ? { topics: [...log.topics, HASH] } : { data: `${log.data}${"00".repeat(32)}` as `0x${string}` }),
      });
      await expect(verifyTransfer(fakeReader({ receipt: { logs: malformed } }), expectedUserOperation))
        .resolves.toEqual({ status: "pending" });
    },
  );
});

describe("verifyTransfer: evidência incerta não vira falha terminal", () => {
  it("rede incorreta fica pendente e não consulta o receipt", async () => {
    let called = false;
    const reader: ReceiptReader = {
      getChainId: async () => 1,
      getTransaction: fakeReader({}).getTransaction,
      getTransactionReceipt: async () => {
        called = true;
        return fakeReader({ receipt: { logs: [transferLog({})] } }).getTransactionReceipt({ hash: HASH });
      },
    };
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
    expect(called).toBe(false);
  });

  it("receipt success sem Transfer esperado fica pendente", async () => {
    await expect(verifyTransfer(fakeReader({}), expected)).resolves.toEqual({ status: "pending" });
  });

  it("Transfer de outro contrato fica pendente", async () => {
    const reader = fakeReader({ receipt: { logs: [transferLog({ address: OTHER_TOKEN })] } });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["origem", { from: STRANGER }],
    ["destino", { to: STRANGER }],
    ["valor", { value: 999_999n }],
  ])("Transfer com %s divergente fica pendente", async (_label, override) => {
    const reader = fakeReader({ receipt: { logs: [transferLog(override)] } });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it("revert comprovado da transação correta continua falha terminal", async () => {
    const reader = fakeReader({ receipt: { status: "reverted", logs: [] } });
    const result = await verifyTransfer(reader, expected);
    expect(result).toMatchObject({ status: "failed", failureEvidence: "transaction" });
    if (result.status === "failed") expect(result.reason).toMatch(/revertida/);
  });

  it("receipt revertido sem UserOperationEvent alvo não prova falha da operação", async () => {
    const reader = fakeReader({ receipt: { status: "reverted", logs: [] } });
    await expect(verifyTransfer(reader, expectedUserOperation)).resolves.toEqual({ status: "pending" });
  });

  it("confirma somente o Transfer exato antes do UserOperationEvent alvo", async () => {
    const targetSegment = fakeReader({
      receipt: { logs: [beforeExecutionLog(), transferLog({}), userOperationEventLog()] },
    });
    await expect(verifyTransfer(targetSegment, expectedUserOperation))
      .resolves.toEqual({ status: "confirmed", blockNumber: 42n });

    const transferAfterTarget = fakeReader({
      receipt: { logs: [beforeExecutionLog(), userOperationEventLog(), transferLog({})] },
    });
    await expect(verifyTransfer(transferAfterTarget, expectedUserOperation))
      .resolves.toEqual({ status: "pending" });
  });

  it("exige BeforeExecution e falha fechado em marcador UserOperationEvent malformado", async () => {
    const transferBeforeExecution = fakeReader({
      receipt: {
        logs: [transferLog({}), beforeExecutionLog(), userOperationEventLog()],
      },
    });
    await expect(verifyTransfer(transferBeforeExecution, expectedUserOperation))
      .resolves.toEqual({ status: "pending" });

    const malformedBoundary = {
      ...userOperationEventLog({ hash: HASH, sender: STRANGER }),
      data: "0x" as const,
    };
    const collapsedSegments = fakeReader({
      receipt: {
        logs: [
          beforeExecutionLog(),
          transferLog({}),
          malformedBoundary,
          userOperationEventLog(),
        ],
      },
    });
    await expect(verifyTransfer(collapsedSegments, expectedUserOperation))
      .resolves.toEqual({ status: "pending" });
  });

  it("aceita somente bundle enviado ao EntryPoint por handleOps direto", async () => {
    const logs = [beforeExecutionLog(), transferLog({}), userOperationEventLog()];
    const unsupportedTransactions = [
      { to: ENTRY_POINT_V06, input: HANDLE_AGGREGATED_OPS_INPUT },
      { to: STRANGER, input: HANDLE_OPS_INPUT },
    ];

    for (const transaction of unsupportedTransactions) {
      await expect(verifyTransfer(
        fakeReader({ transaction, receipt: { logs } }),
        expectedUserOperation,
      )).resolves.toEqual({ status: "pending" });
    }
  });

  it("mantém pendente quando a transação do bundle ainda não existe e relança outros erros", async () => {
    const notFound = Object.assign(new Error("transaction not found"), {
      name: "TransactionNotFoundError",
    });
    await expect(verifyTransfer(
      fakeReader({ transactionError: notFound }),
      expectedUserOperation,
    )).resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(
      fakeReader({ transactionError: new Error("rpc indisponível") }),
      expectedUserOperation,
    )).rejects.toThrow("rpc indisponível");
  });

  it("rejeita evidência ambígua, emitida por contrato errado ou com identidade divergente", async () => {
    const ambiguousLogs = [
      [
        beforeExecutionLog(),
        transferLog({}),
        userOperationEventLog(),
        transferLog({}),
        userOperationEventLog(),
      ],
      [beforeExecutionLog(), transferLog({}), transferLog({}), userOperationEventLog()],
      [beforeExecutionLog(), transferLog({}), userOperationEventLog({ address: STRANGER })],
      [beforeExecutionLog(), transferLog({}), userOperationEventLog({ sender: STRANGER })],
      [beforeExecutionLog(), transferLog({}), userOperationEventLog({ hash: HASH })],
    ];

    for (const logs of ambiguousLogs) {
      await expect(verifyTransfer(fakeReader({ receipt: { logs } }), expectedUserOperation))
        .resolves.toEqual({ status: "pending" });
    }
  });

  it("UserOperationEvent alvo com success=false é falha comprovada", async () => {
    const reader = fakeReader({
      receipt: { logs: [beforeExecutionLog(), transferLog({}), userOperationEventLog({ success: false })] },
    });
    await expect(verifyTransfer(reader, expectedUserOperation)).resolves.toMatchObject({
      status: "failed",
      failureEvidence: "user_operation",
      reason: expect.stringMatching(/EntryPoint/),
    });
  });

  it("Transfer exato na rede correta continua confirmado", async () => {
    const reader = fakeReader({ receipt: { logs: [transferLog({ address: getAddress(TOKEN) })] } });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it("receipt ainda ausente fica pendente e erro de RPC relança", async () => {
    await expect(verifyTransfer(fakeReader({ error: new TransactionReceiptNotFoundError({ hash: HASH }) }), expected))
      .resolves.toEqual({ status: "pending" });
    await expect(verifyTransfer(fakeReader({ error: new Error("rpc indisponível") }), expected)).rejects.toThrow("rpc indisponível");
  });
});
