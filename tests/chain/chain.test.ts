import { describe, expect, it, vi } from "vitest";
import {
  TransactionReceiptNotFoundError,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  keccak256,
  parseTransaction,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PersistedOperation } from "../../src/lib/wallet/wallet-provider.ts";
import {
  centsToUnits,
  createTreasurySender,
  createSepoliaClients,
  encodeTransferCall,
  mockUsdcAbi,
  pimlicoBundlerUrl,
  readRpcUpstreams,
  readSepoliaConfig,
  validateSepolia,
  verifyTransfer,
  type ExpectedTransfer,
  type TransferReceipt,
  type ReceiptReader,
} from "../../src/lib/chain/index.ts";

const SEPOLIA = 11155111;
const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const OTHER_TOKEN = "0x9999999999999999999999999999999999999999" as const;
const FROM = "0x2222222222222222222222222222222222222222" as const;
const TO = "0x3333333333333333333333333333333333333333" as const;
const STRANGER = "0x4444444444444444444444444444444444444444" as const;
const HASH = `0x${"ab".repeat(32)}` as const;
const BLOCK_HASH = `0x${"ef".repeat(32)}` as const;

it("valida rede, bytecode e decimais do contrato antes do uso", async () => {
  function client(chainId: number, code: string, decimals: number) {
    return createPublicClient({ transport: custom({
      async request({ method }) {
        if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
        if (method === "eth_getCode") return code;
        if (method === "eth_call") return encodeAbiParameters([{ type: "uint8" }], [decimals]);
        throw new Error("Método inesperado");
      },
    }, { retryCount: 0 }) });
  }
  await expect(validateSepolia(client(SEPOLIA, "0x60", 6), TOKEN)).resolves.toBeUndefined();
  await expect(validateSepolia(client(1, "0x60", 6), TOKEN)).rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
  await expect(validateSepolia(client(SEPOLIA, "0x", 6), TOKEN)).rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
  await expect(validateSepolia(client(SEPOLIA, "0x60", 18), TOKEN)).rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
});

type Receipt = TransferReceipt;
type Log = Pick<Receipt["logs"][number], "address" | "topics" | "data">;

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
  receipt?: Omit<Partial<Receipt>, "logs"> & { logs?: readonly Log[] };
  error?: unknown;
}): ReceiptReader {
  return {
    async getChainId() { return opts.chainId ?? SEPOLIA; },
    async getTransaction() {
      return {
        hash: HASH, blockHash: BLOCK_HASH, blockNumber: 42n, transactionIndex: 0,
        from: FROM, to: TOKEN, input: encodeTransferCall(TO, 1_000_000n),
        nonce: 0, value: 0n, gas: 100_000n, chainId: SEPOLIA, type: "eip1559",
        typeHex: "0x2",
        maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gasPrice: 2n,
        accessList: [], r: HASH, s: BLOCK_HASH, v: 0n, yParity: 0,
      };
    },
    async getBlock(args) {
      return { number: "blockTag" in args ? 42n : args.blockNumber, hash: BLOCK_HASH };
    },
    async getTransactionReceipt() {
      if (opts.error) throw opts.error;
      const logs = opts.receipt?.logs ?? [];
      return {
        status: "success", transactionHash: HASH, blockHash: BLOCK_HASH, blockNumber: 42n,
        from: FROM, to: TOKEN, contractAddress: null, transactionIndex: 0, type: "eip1559",
        gasUsed: 50_000n, cumulativeGasUsed: 50_000n, effectiveGasPrice: 2n,
        logsBloom: logsBloom(logs),
        ...opts.receipt,
        logs: logs.map((log, logIndex) => ({
          blockHash: BLOCK_HASH, blockNumber: 42n, transactionHash: HASH, removed: false,
          transactionIndex: 0, logIndex, ...log,
        })),
      };
    },
  };
}

function readers(opts: Parameters<typeof fakeReader>[0]): readonly [ReceiptReader, ReceiptReader] {
  return [fakeReader(opts), fakeReader(opts)];
}

const expected: ExpectedTransfer = {
  txHash: HASH,
  token: TOKEN,
  from: FROM,
  to: TO,
  units: 1_000_000n,
  chainId: SEPOLIA,
};

describe("verifyTransfer", () => {
  it("confirma Transfer correto (endereços em checksum/minúsculas)", async () => {
    await expect(verifyTransfer(readers({ receipt: { logs: [transferLog({ address: getAddress(TOKEN) })] } }), expected))
      .resolves.toEqual({ status: "confirmed", blockNumber: 42n });
  });

  it("ignora logs não relacionados e confirma o Transfer correspondente", async () => {
    const reader = readers({
      receipt: { logs: [transferLog({ address: OTHER_TOKEN }), transferLog({ value: 5n }), transferLog({})] },
    });
    await expect(verifyTransfer(reader, expected)).resolves.toMatchObject({ status: "confirmed" });
  });

  it("falha quando a transação reverteu", async () => {
    const reader = readers({ receipt: { status: "reverted", logs: [] } });
    const result = await verifyTransfer(reader, expected);
    expect(result).toMatchObject({ status: "failed" });
    if (result.status === "failed") expect(result.reason).toMatch(/revertida/);
  });

  it("retorna pending quando o receipt ainda não existe", async () => {
    const reader = readers({ error: new TransactionReceiptNotFoundError({ hash: HASH }) });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it("fica pendente em rede incorreta sem consultar o receipt", async () => {
    let called = false;
    const reader: ReceiptReader = {
      ...fakeReader({}),
      getChainId: async () => 1,
      getTransaction: fakeReader({}).getTransaction,
      getTransactionReceipt: async () => {
        called = true;
        return fakeReader({ receipt: { logs: [transferLog({})] } }).getTransactionReceipt({ hash: HASH });
      },
    };
    await expect(verifyTransfer([reader, fakeReader({})], expected)).resolves.toEqual({ status: "pending" });
    expect(called).toBe(false);
  });

  it("fica pendente quando o Transfer vem de outro contrato", async () => {
    const reader = readers({ receipt: { logs: [transferLog({ address: OTHER_TOKEN })] } });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it.each([
    ["origem", { from: STRANGER }],
    ["destino", { to: STRANGER }],
    ["valor", { value: 999_999n }],
  ])("fica pendente com %s divergente", async (_label, override) => {
    const reader = readers({ receipt: { logs: [transferLog(override)] } });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });

  it("fica pendente quando não há logs", async () => {
    await expect(verifyTransfer(readers({}), expected)).resolves.toEqual({ status: "pending" });
  });

  it("mantém a reserva quando um RPC está indisponível", async () => {
    const reader = readers({ error: new Error("rpc indisponível") });
    await expect(verifyTransfer(reader, expected)).resolves.toEqual({ status: "pending" });
  });
});

describe("mock-usdc helpers", () => {
  it("centsToUnits converte para 6 decimais e rejeita negativos", () => {
    expect(centsToUnits(0n)).toBe(0n);
    expect(centsToUnits(1n)).toBe(10_000n);
    expect(centsToUnits(12_345n)).toBe(123_450_000n);
    expect(() => centsToUnits(-1n)).toThrow(RangeError);
  });

  it("encodeTransferCall gera calldata ERC-20 decodificável", () => {
    const data = encodeTransferCall(TO, 123_450_000n);
    expect(data.startsWith("0xa9059cbb")).toBe(true);
    const decoded = decodeFunctionData({ abi: mockUsdcAbi, data });
    expect(decoded.functionName).toBe("transfer");
    expect(decoded.args).toEqual([getAddress(TO), 123_450_000n]);
  });
});

describe("createTreasurySender", () => {
  it("prepara o transfer do token e devolve o hash", async () => {
    const calls: unknown[] = [];
    const sender = createTreasurySender({
      token: TOKEN,
      walletClient: {
        account: { address: FROM },
        signTransfer: async (args) => {
          calls.push(args);
          return { txHash: HASH };
        },
      },
    });
    expect(sender.address).toBe(FROM);
    await expect(sender.prepareTransfer(TO, 10n)).resolves.toEqual({ txHash: HASH });
    expect(calls).toEqual([{ address: TOKEN, abi: mockUsdcAbi, functionName: "transfer", args: [TO, 10n] }]);
    await expect(sender.prepareTransfer(TO, 10n, OTHER_TOKEN)).resolves.toEqual({ txHash: HASH });
    expect(calls[1]).toEqual({ address: OTHER_TOKEN, abi: mockUsdcAbi, functionName: "transfer", args: [TO, 10n] });
    await expect(sender.prepareTransfer(TO, 10n, "0x1234")).rejects.toThrow(/token/i);
    await expect(sender.prepareTransfer(TO, 0n)).rejects.toThrow();
  });
});

describe("readSepoliaConfig", () => {
  const KEY = `0x${"01".repeat(32)}` as const;
  const ADDRESS = privateKeyToAccount(KEY).address;
  const env = {
    ALCHEMY_RPC_URL: "https://eth-sepolia.example/v2/secret-token",
    CONFIRMATION_RPC_URL: "https://confirmation.example/rpc/second-secret",
    PIMLICO_API_KEY: "pim_secretPimlicoKey123",
    MOCK_USDC_ADDRESS: TOKEN,
    TREASURY_ADDRESS: ADDRESS.toLowerCase(),
    TREASURY_PRIVATE_KEY: KEY,
  };

  function stubSepoliaRpc(options: {
    ack?: `0x${string}`; confirmationDown?: boolean; primaryCheckDown?: boolean;
    confirmationChain?: string; confirmationCode?: string; confirmationDecimals?: number;
    confirmationMethodError?: string; primaryCode?: string;
  } = {}) {
    const calls: { url: string; method: string; params: unknown[] }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const request = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
      calls.push({ url, method: request.method, params: request.params });
      if (options.confirmationDown && url === env.CONFIRMATION_RPC_URL) throw new Error("Confirmation unavailable");
      if (options.primaryCheckDown && url === env.ALCHEMY_RPC_URL
        && ["eth_chainId", "eth_getCode", "eth_call"].includes(request.method)) {
        throw new Error("Synthetic read-only primary precondition unavailable");
      }
      if (url === env.CONFIRMATION_RPC_URL && options.confirmationMethodError === request.method) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Synthetic read error" } }), {
          headers: { "content-type": "application/json" },
        });
      }
      let result: unknown;
      switch (request.method) {
        case "eth_chainId": result = url === env.CONFIRMATION_RPC_URL ? options.confirmationChain ?? "0xaa36a7" : "0xaa36a7"; break;
        case "eth_getCode": result = url === env.CONFIRMATION_RPC_URL && options.confirmationCode !== undefined
          ? options.confirmationCode
          : url === env.ALCHEMY_RPC_URL && options.primaryCode !== undefined
            ? options.primaryCode : String(request.params[0]).toLowerCase() === OTHER_TOKEN ? "0x60" : "0x"; break;
        case "eth_call": {
          const call = request.params[0] as { data: string };
          result = call.data === "0x313ce567"
            ? encodeAbiParameters([{ type: "uint8" }], [url === env.CONFIRMATION_RPC_URL ? options.confirmationDecimals ?? 6 : 6])
            : encodeAbiParameters([{ type: "bool" }], [true]);
          break;
        }
        case "eth_getTransactionCount": result = "0x7"; break;
        case "eth_estimateGas": result = "0x186a0"; break;
        case "eth_maxPriorityFeePerGas": result = "0x1"; break;
        case "eth_gasPrice": result = "0x2"; break;
        case "eth_getBlockByNumber":
          result = { number: "0x2a", hash: BLOCK_HASH, baseFeePerGas: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0" };
          break;
        case "eth_sendRawTransaction":
        case "eth_sendUserOperation": result = options.ack ?? HASH; break;
        default: throw new Error("Método RPC não esperado no teste");
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
        headers: { "content-type": "application/json" },
      });
    }));
    return calls;
  }

  const operation: PersistedOperation = {
    id: "synthetic-transfer", accountId: "synthetic-account", direction: "mb_to_wallet", status: "submitted",
    amountCents: 100n, amountUnits: 1_000_000n, outcome: "confirmed", walletAddress: TO, ownerAddress: FROM,
    fromAddress: ADDRESS, toAddress: TO, token: OTHER_TOKEN, txHash: HASH, candidateTxHash: null,
    userOpHash: null, createdAt: 0, submittedAt: 0,
  };

  it("aceita configuração válida", () => {
    expect(readSepoliaConfig(env)).toEqual({
      rpcUrl: env.ALCHEMY_RPC_URL,
      confirmationRpcUrl: env.CONFIRMATION_RPC_URL,
      pimlicoApiKey: env.PIMLICO_API_KEY,
      token: TOKEN,
      treasuryAddress: ADDRESS,
      treasuryPrivateKey: KEY,
    });
  });

  it.each([
    undefined,
    "http://confirmation.example/private",
    "https://eth-sepolia.example/another-key",
    "https://ETH-SEPOLIA.example:443/another-key",
    "https://eth-sepolia.example./another-key",
    "https://user:password@eth-sepolia.example/another-key",
  ])("rejeita confirmação ausente, insegura ou equivalente sem ecoar valores: %s", (url) => {
    expect(() => readSepoliaConfig({ ...env, CONFIRMATION_RPC_URL: url })).toThrow(/CONFIRMATION_RPC_URL/);
    try {
      readSepoliaConfig({ ...env, CONFIRMATION_RPC_URL: url });
    } catch (error) {
      const message = (error as Error).message;
      for (const secret of ["another-key", "private", "password", "secret-token", KEY]) {
        expect(message).not.toContain(secret);
      }
    }
  });

  it("cria leitores separados e observa sem depender do contrato atualmente configurado", async () => {
    const calls = stubSepoliaRpc();
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      expect(clients.publicClient).not.toBe(clients.confirmationClient);
      await expect(clients.initialize()).resolves.toBeUndefined();
      expect(calls.map(({ url, method }) => ({ url, method }))).toEqual(expect.arrayContaining([
        { url: env.ALCHEMY_RPC_URL, method: "eth_chainId" },
        { url: env.CONFIRMATION_RPC_URL, method: "eth_chainId" },
      ]));
      expect(calls.some(({ method }) => method === "eth_getCode" || method === "eth_call")).toBe(false);
      await expect(validateSepolia(clients.publicClient, OTHER_TOKEN)).resolves.toBeUndefined();
      await expect(validateSepolia(clients.publicClient, TOKEN)).rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("assina o token histórico com o nonce pending da tesouraria, não o token atual", async () => {
    const calls = stubSepoliaRpc();
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const prepared = await clients.treasury.prepareTransfer(TO, 1_000_000n, OTHER_TOKEN);
      expect(prepared.signedPayload).toBeDefined();
      const signed = parseTransaction(prepared.signedPayload!);
      expect(signed.to?.toLowerCase()).toBe(OTHER_TOKEN);
      expect(signed.data).toBe(encodeTransferCall(TO, 1_000_000n));
      expect(signed.nonce).toBe(7);
      const nonceRequest = calls.find(({ method }) => method === "eth_getTransactionCount");
      expect(nonceRequest?.params).toEqual([ADDRESS, "pending"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("não substitui a segunda fonte indisponível e permite reinicialização após recuperação", async () => {
    const options = { confirmationDown: true };
    stubSepoliaRpc(options);
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      await expect(clients.initialize()).rejects.toMatchObject({ code: "SEPOLIA_UNAVAILABLE" });
      options.confirmationDown = false;
      await expect(clients.initialize()).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["mb_to_wallet", "wallet_to_mb"] as const)("recupera o envio autorizado sem depender da fonte de confirmação: %s", async (direction) => {
    const calls = stubSepoliaRpc({ confirmationDown: true });
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const payload = direction === "mb_to_wallet" ? "0x1234" : JSON.stringify({
        sender: FROM, nonce: "0x0", initCode: "0x", callData: "0x1234",
        callGasLimit: "0x186a0", verificationGasLimit: "0x186a0", preVerificationGas: "0x5208",
        maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: "0x", signature: "0x1234",
      });
      const persisted = { ...operation, direction, userOpHash: HASH, tokenValidated: true };
      await clients.preflightBroadcast(persisted, payload);
      await expect(clients.broadcast(persisted, payload)).resolves.toBeUndefined();
      const method = direction === "mb_to_wallet" ? "eth_sendRawTransaction" : "eth_sendUserOperation";
      const sent = calls.filter((call) => call.method === method);
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toBe(direction === "mb_to_wallet" ? env.ALCHEMY_RPC_URL : pimlicoBundlerUrl(env.PIMLICO_API_KEY));
      expect(sent[0].params[0]).toEqual(direction === "mb_to_wallet" ? payload : JSON.parse(payload));
      expect(calls.some(({ url }) => url === env.CONFIRMATION_RPC_URL)).toBe(false);
      expect(calls.filter((call) => call.method === "eth_getCode").map((call) => call.params[0]))
        .toEqual(direction === "mb_to_wallet" ? [OTHER_TOKEN] : []);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["mb_to_wallet", "wallet_to_mb"] as const)("valida precondições antes do efeito e preserva ACK exato: %s", async (direction) => {
    const calls = stubSepoliaRpc();
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const payload = direction === "mb_to_wallet" ? "0x1234" : JSON.stringify({
        sender: FROM, nonce: "0x0", initCode: "0x", callData: "0x1234",
        callGasLimit: "0x186a0", verificationGasLimit: "0x186a0", preVerificationGas: "0x5208",
        maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", paymasterAndData: "0x", signature: "0x1234",
      });
      const persisted = { ...operation, direction, userOpHash: HASH };
      await clients.preflightBroadcast(persisted, payload);
      await expect(clients.broadcast(persisted, payload)).resolves.toBeUndefined();
      const sendMethod = direction === "mb_to_wallet" ? "eth_sendRawTransaction" : "eth_sendUserOperation";
      expect(calls.filter(({ method }) => method === sendMethod)).toHaveLength(1);
      expect(calls.filter(({ method }) => method === "eth_getCode").map(({ params }) => params[0]))
        .toEqual(direction === "mb_to_wallet" ? [OTHER_TOKEN] : [OTHER_TOKEN, OTHER_TOKEN]);
      await expect(clients.preflightBroadcast({ ...persisted, token: null }, payload))
        .rejects.toMatchObject({ code: "INDETERMINATE_TOKEN" });
      if (direction === "mb_to_wallet") {
        await expect(clients.preflightBroadcast({ ...persisted, token: TOKEN }, payload))
          .rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
      }
      expect(calls.filter(({ method }) => method === sendMethod)).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["mb_to_wallet", "wallet_to_mb"] as const)("recusa ACK de outra operação: %s", async (direction) => {
    stubSepoliaRpc({ ack: BLOCK_HASH });
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const payload = direction === "mb_to_wallet" ? "0x1234" : JSON.stringify({ sender: FROM });
      await expect(clients.broadcast({ ...operation, direction, userOpHash: HASH }, payload))
        .rejects.toThrow(/hash diferente/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("autentica o token fixado antes de admitir AA histórica e só atesta sucesso real", async () => {
    const calls = stubSepoliaRpc();
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const persisted = { ...operation, direction: "wallet_to_mb" as const };
      await expect(clients.validateTokenContract(OTHER_TOKEN)).resolves.toBeUndefined();
      await expect(clients.validateTokenContract(TOKEN)).rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
      await expect(clients.preflightBroadcast(persisted, "{}")).resolves.toEqual({ tokenValidated: true });
      await expect(clients.preflightBroadcast({ ...persisted, token: TOKEN }, "{}"))
        .rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
      expect(calls.some(({ method }) => method === "eth_sendUserOperation")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { confirmationChain: "0x1" },
    { confirmationCode: "0x" },
    { confirmationCode: "0x61" },
    { confirmationCode: "0x0" },
    { confirmationCode: "0xgg" },
    { primaryCode: "0xgg", confirmationCode: "0xgg" },
    { confirmationDecimals: 18 },
    { confirmationDown: true },
    { confirmationMethodError: "eth_chainId" },
    { confirmationMethodError: "eth_getCode" },
    { confirmationMethodError: "eth_call" },
  ])("rejects non-corroborated AA admission and historical preflight: %j", async (options) => {
    const calls = stubSepoliaRpc(options);
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const persisted = { ...operation, direction: "wallet_to_mb" as const, tokenValidated: false };
      await expect(clients.validateTokenContract(OTHER_TOKEN)).rejects.toMatchObject({
        code: options.confirmationDown || options.confirmationMethodError ? "SEPOLIA_UNAVAILABLE" : "INVALID_SEPOLIA_CONFIG",
      });
      await expect(clients.preflightBroadcast(persisted, "{}")).rejects.toMatchObject({
        code: options.confirmationDown || options.confirmationMethodError ? "SEPOLIA_UNAVAILABLE" : "INVALID_SEPOLIA_CONFIG",
      });
      expect(calls.some(({ method }) => method.startsWith("eth_send"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("corroborates both sources afresh and recovers without conflating treasury policy", async () => {
    const options = { confirmationCode: "0x60" };
    const calls = stubSepoliaRpc(options);
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      await expect(clients.validateTokenContract(OTHER_TOKEN)).resolves.toBeUndefined();
      const aa = { ...operation, direction: "wallet_to_mb" as const, tokenValidated: false };
      options.confirmationCode = "0x61";
      await expect(clients.preflightBroadcast(aa, "{}")).rejects.toMatchObject({ code: "INVALID_SEPOLIA_CONFIG" });
      await expect(clients.preflightBroadcast(operation, "0x1234")).resolves.toBeUndefined();
      options.confirmationCode = "0x60";
      await expect(clients.preflightBroadcast(aa, "{}")).resolves.toEqual({ tokenValidated: true });
      for (const url of [env.ALCHEMY_RPC_URL, env.CONFIRMATION_RPC_URL]) {
        expect(calls.filter(call => call.url === url && call.method === "eth_getCode")).not.toHaveLength(0);
        expect(calls.filter(call => call.url === url && call.method === "eth_call")).not.toHaveLength(0);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("envia AA validada na admissão sem repetir leituras primárias após a claim", async () => {
    const calls = stubSepoliaRpc({ primaryCheckDown: true });
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      const persisted = { ...operation, direction: "wallet_to_mb" as const, userOpHash: HASH, tokenValidated: true };
      const payload = JSON.stringify({ sender: FROM });
      await expect(clients.preflightBroadcast(persisted, payload)).resolves.toBeUndefined();
      await expect(clients.broadcast(persisted, payload)).resolves.toBeUndefined();
      expect(calls.map(({ method }) => method)).toEqual(["eth_sendUserOperation"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mantém preflight da tesouraria somente leitura e recuperável antes do envio", async () => {
    const options = { primaryCheckDown: true };
    const calls = stubSepoliaRpc(options);
    try {
      const clients = createSepoliaClients(readSepoliaConfig(env));
      await expect(clients.preflightBroadcast(operation, "0x1234"))
        .rejects.toMatchObject({ code: "SEPOLIA_UNAVAILABLE" });
      expect(calls.some(({ method }) => method.startsWith("eth_send"))).toBe(false);
      options.primaryCheckDown = false;
      await clients.preflightBroadcast(operation, "0x1234");
      const beforeSend = calls.length;
      await clients.broadcast(operation, "0x1234");
      expect(calls.slice(beforeSend).map(({ method }) => method)).toEqual(["eth_sendRawTransaction"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejeita chave que não corresponde ao endereço sem ecoar segredos", () => {
    const bad = { ...env, TREASURY_ADDRESS: STRANGER };
    expect(() => readSepoliaConfig(bad)).toThrow(/não corresponde/);
    try {
      readSepoliaConfig({ ...bad, ALCHEMY_RPC_URL: "http://insecure/secret-token" });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(KEY.slice(2));
      expect(message).not.toContain("secret-token");
    }
  });

  it("rejeita variáveis ausentes ou malformadas", () => {
    expect(() => readSepoliaConfig({})).toThrow(/ALCHEMY_RPC_URL.*CONFIRMATION_RPC_URL/);
    expect(() => readSepoliaConfig({ ...env, PIMLICO_API_KEY: "bad key!" })).toThrow(/PIMLICO_API_KEY/);
    try {
      readSepoliaConfig({ ...env, PIMLICO_API_KEY: "a b" });
    } catch (error) {
      expect((error as Error).message).not.toContain("secretPimlicoKey");
    }
  });

  it("readRpcUpstreams lê só RPC e Pimlico e monta a URL do bundler Sepolia", () => {
    expect(readRpcUpstreams({ ALCHEMY_RPC_URL: env.ALCHEMY_RPC_URL, PIMLICO_API_KEY: env.PIMLICO_API_KEY })).toEqual({
      rpcUrl: env.ALCHEMY_RPC_URL,
      bundlerUrl: "https://api.pimlico.io/v2/sepolia/rpc?apikey=pim_secretPimlicoKey123",
    });
    expect(pimlicoBundlerUrl("k_1")).toBe("https://api.pimlico.io/v2/sepolia/rpc?apikey=k_1");
    expect(() => readRpcUpstreams({ ALCHEMY_RPC_URL: env.ALCHEMY_RPC_URL })).toThrow(/PIMLICO_API_KEY/);
    try {
      readRpcUpstreams({ ALCHEMY_RPC_URL: "http://insecure/secret-token", PIMLICO_API_KEY: env.PIMLICO_API_KEY });
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-token");
    }
    expect(() => readSepoliaConfig({ ...env, TREASURY_PRIVATE_KEY: "0x1234" })).toThrow(/TREASURY_PRIVATE_KEY/);
  });
});
