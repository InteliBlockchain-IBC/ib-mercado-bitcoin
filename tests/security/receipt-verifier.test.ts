import { describe, expect, it } from "vitest";
import { TransactionReceiptNotFoundError, encodeAbiParameters, encodeEventTopics, getAddress } from "viem";
import { mockUsdcAbi, verifyTransfer, type ExpectedTransfer, type ReceiptReader } from "../../src/lib/chain/index.ts";

const SEPOLIA = 11155111;
const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const OTHER_TOKEN = "0x9999999999999999999999999999999999999999" as const;
const FROM = "0x2222222222222222222222222222222222222222" as const;
const TO = "0x3333333333333333333333333333333333333333" as const;
const STRANGER = "0x4444444444444444444444444444444444444444" as const;
const HASH = `0x${"ab".repeat(32)}` as const;

interface Receipt {
  status: "success" | "reverted";
  blockNumber: bigint;
  logs: readonly { address: `0x${string}`; topics: readonly `0x${string}`[]; data: `0x${string}` }[];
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

function fakeReader(opts: {
  chainId?: number;
  receipt?: Partial<Receipt>;
  error?: unknown;
  onReceipt?: () => void;
}): ReceiptReader {
  return {
    async getChainId() {
      return opts.chainId ?? SEPOLIA;
    },
    async getTransactionReceipt() {
      opts.onReceipt?.();
      if (opts.error) throw opts.error;
      return { status: "success", blockNumber: 42n, logs: [], ...opts.receipt };
    },
  };
}

const expected: ExpectedTransfer = {
  txHash: HASH,
  token: TOKEN,
  from: FROM,
  to: TO,
  units: 1_000_000n,
  chainId: SEPOLIA,
};

describe("verifyTransfer: evidência incerta não vira falha terminal", () => {
  it("rede incorreta fica pendente e não consulta o receipt", async () => {
    let called = false;
    const reader: ReceiptReader = {
      getChainId: async () => 1,
      getTransactionReceipt: async () => {
        called = true;
        return { status: "success", blockNumber: 1n, logs: [transferLog({})] };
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
    const reader = fakeReader({ receipt: { status: "reverted", logs: [transferLog({})] } });
    const result = await verifyTransfer(reader, expected);
    expect(result).toMatchObject({ status: "failed" });
    if (result.status === "failed") expect(result.reason).toMatch(/revertida/);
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
