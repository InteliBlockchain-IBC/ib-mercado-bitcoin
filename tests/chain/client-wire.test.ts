import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, parseAbi, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import { createSepoliaClients, encodeTransferCall, ENTRY_POINT_V06, mockUsdcAbi, parseSignedUserOperation, verifyTransfer } from "../../src/lib/chain/index.ts";
import { PrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import type { Ledger } from "../../src/lib/domain/ledger.ts";
import type { PersistedOperation } from "../../src/lib/wallet/wallet-provider.ts";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";

const TOKEN = `0x${"11".repeat(20)}` as const;
const USER = `0x${"22".repeat(20)}` as const;
const OWNER = `0x${"33".repeat(20)}` as const;
const BUNDLER = `0x${"44".repeat(20)}` as const;
const KEY = `0x${"01".repeat(32)}` as const;
const TREASURY = privateKeyToAccount(KEY).address;
const SEED = `0x${"ab".repeat(32)}` as const;
const BUNDLE = `0x${"cd".repeat(32)}` as const;
const FALSE_HASH = `0x${"66".repeat(32)}` as const;
const BLOCK = `0x${"ef".repeat(32)}` as const;
const ZERO = `0x${"00".repeat(20)}` as const;
const NOW = 1_700_000_000_000;
const config = {
  rpcUrl: "https://primary.synthetic.invalid/rpc", confirmationRpcUrl: "https://secondary.synthetic.invalid/rpc",
  pimlicoApiKey: "synthetic-key", token: TOKEN, treasuryAddress: TREASURY, treasuryPrivateKey: KEY,
};
const signedOperation = {
  sender: USER, nonce: 0n, initCode: "0x",
  callData: encodeFunctionData({
    abi: parseAbi(["function execute(address target,uint256 value,bytes data)"]), functionName: "execute",
    args: [TOKEN, 0n, encodeTransferCall(TREASURY, 1_000_000n)],
  }),
  callGasLimit: 100_000n, verificationGasLimit: 100_000n, preVerificationGas: 21_000n,
  maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, paymasterAndData: "0x", signature: "0x1234",
} as const;
const USER_OP = getUserOperationHash({
  chainId: 11155111, entryPointAddress: ENTRY_POINT_V06, entryPointVersion: "0.6", userOperation: signedOperation,
});
const rawOperation = Object.fromEntries(Object.entries(signedOperation).map(([key, value]) => [key, typeof value === "bigint" ? toHex(value) : value]));
const eventAbi = parseAbi([
  "event BeforeExecution()",
  "event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)",
]);
type Log = { address: Hex; topics: readonly Hex[]; data: Hex };
function transfer(from: Hex, to: Hex): Log {
  return {
    address: TOKEN,
    topics: encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer", args: { from, to } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [1_000_000n]),
  };
}
function bloom(logs: readonly Log[]): Hex {
  const bytes = new Uint8Array(256);
  for (const log of logs) for (const value of [log.address, ...log.topics]) {
    const hash = keccak256(value);
    for (let i = 0; i < 6; i += 2) {
      const bit = Number.parseInt(hash.slice(2 + i * 2, 6 + i * 2), 16) & 2047;
      bytes[255 - (bit >> 3)] |= 1 << (bit & 7);
    }
  }
  return toHex(bytes);
}
function wire(success: boolean) {
  const options = {
    history: true, outage: false, receiptOutage: false, locator: BUNDLE as string,
    ancillary: { actualGasCost: "0xnot-a-quantity" } as Record<string, unknown>,
    beforeEvidence: undefined as (() => void) | undefined,
    lookup: undefined as (() => Promise<null>) | undefined,
    directRevert: false,
    mutate: undefined as ((url: string, method: string, result: unknown) => unknown) | undefined,
  };
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const request = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push({ url, method: request.method });
    let result: unknown;
    if (request.method === "eth_getUserOperationReceipt") {
      if (options.lookup) await options.lookup();
      result = options.history ? {
        userOpHash: FALSE_HASH, sender: OWNER, success: !success,
        actualGasUsed: "0x1", nonce: "0x0", logs: [],
        receipt: { transactionHash: options.locator, blockNumber: "0x2a" },
        ...options.ancillary,
      } : null;
    } else {
      if (["eth_chainId", "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getBlockByNumber"].includes(request.method)) {
        options.beforeEvidence?.();
      }
      if (options.outage && url === config.confirmationRpcUrl) throw new Error("Synthetic confirmation outage");
      if (options.receiptOutage && url === config.confirmationRpcUrl && request.method === "eth_getTransactionReceipt") {
        throw new Error("Synthetic confirmation receipt outage");
      }
      if (request.method === "eth_chainId") result = "0xaa36a7";
      else if (request.method === "eth_getCode") result = "0x60";
      else if (request.method === "eth_call") result = encodeAbiParameters([{ type: "uint8" }], [6]);
      else if (request.method === "eth_getTransactionByHash" || request.method === "eth_getTransactionReceipt") {
        const hash = request.params[0];
        if (hash !== SEED && hash !== BUNDLE) result = null;
        else {
          const seed = hash === SEED;
          const logs: Log[] = seed ? (options.directRevert ? [] : [transfer(TREASURY, USER)]) : [
            { address: ENTRY_POINT_V06, topics: encodeEventTopics({ abi: eventAbi, eventName: "BeforeExecution" }) as Hex[], data: "0x" },
            ...(success ? [transfer(USER, TREASURY)] : []),
            {
              address: ENTRY_POINT_V06,
              topics: encodeEventTopics({ abi: eventAbi, eventName: "UserOperationEvent", args: { userOpHash: USER_OP, sender: USER, paymaster: ZERO } }) as Hex[],
              data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [0n, success, 1n, 1n]),
            },
          ];
          const common = { blockHash: BLOCK, blockNumber: "0x2a", transactionIndex: "0x0", from: seed ? TREASURY : BUNDLER, to: seed ? TOKEN : ENTRY_POINT_V06 };
          result = request.method === "eth_getTransactionByHash" ? {
            ...common, hash, nonce: "0x0", value: "0x0", gas: "0x186a0", chainId: "0xaa36a7", type: "0x2",
            gasPrice: "0x2", maxFeePerGas: "0x2", maxPriorityFeePerGas: "0x1", accessList: [], r: "0x1", s: "0x2", yParity: "0x0",
            input: seed ? encodeTransferCall(USER, 1_000_000n) : encodeFunctionData({ abi: entryPoint06Abi, functionName: "handleOps", args: [[signedOperation], TREASURY] }),
          } : {
            ...common, transactionHash: hash, contractAddress: null, status: seed && options.directRevert ? "0x0" : "0x1", type: "0x02",
            gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: "0x2", logsBloom: bloom(logs),
            logs: logs.map((log, index) => ({ ...log, blockHash: BLOCK, blockNumber: "0x2a", transactionHash: hash, transactionIndex: "0x0", logIndex: toHex(index), removed: false })),
          };
        }
      } else if (request.method === "eth_getBlockByNumber") {
        result = { number: "0x2a", hash: BLOCK, timestamp: "0x6553f100", transactions: [SEED, BUNDLE] };
      } else if (request.method === "eth_sendUserOperation") result = USER_OP;
      else throw new Error("Unexpected synthetic RPC request");
    }
    if (options.mutate) result = options.mutate(url, request.method, result);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), { headers: { "content-type": "application/json" } });
  }));
  return { options, calls };
}
function provider() {
  const clients = createSepoliaClients(config);
  return new PrivyWalletProvider({
    token: TOKEN, ...clients,
    // Seed only: all receipt evidence still crosses the real RPC formatters.
    treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: SEED }) },
  });
}
function operation(): PersistedOperation {
  return {
    id: "wire-aa", accountId: "wire-account", direction: "wallet_to_mb", status: "submitted",
    amountCents: 100n, amountUnits: 1_000_000n, outcome: "confirmed", walletAddress: USER, ownerAddress: OWNER,
    fromAddress: USER, toAddress: TREASURY, token: TOKEN, txHash: null, candidateTxHash: null, userOpHash: USER_OP,
    createdAt: NOW, submittedAt: NOW,
  };
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("raw bundler locators through createSepoliaClients", () => {
  it.each([true, false].flatMap(success => [false, true].map(archived => ({ success, archived }))))(
    "settles retained evidence across restart without a never-resolving lookup, success=$success archived=$archived", async ({ success, archived }) => {
    const dir = mkdtempSync(join(tmpdir(), "chain-wire-"));
    vi.stubEnv("HOME", dir);
    const path = join(dir, "ledger.sqlite");
    const { options } = wire(success);
    let ledger: Ledger | undefined;
    try {
      ledger = syntheticLedger(path, provider());
      ledger.requestCode("wire@example.test", NOW);
      const login = ledger.login("wire@example.test", "123456", NOW);
      const account = ledger.accountForSession(login.token, NOW)!;
      ledger.linkWallet(account, USER, OWNER);
      await ledger.transfer(account, { direction: "mb_to_wallet", amount: "1" }, "wire-seed", NOW);
      await ledger.advance(account, NOW + 1);
      expect(ledger.state(account).balances.walletAvailable).toBe("1.00");
      const awaiting = (await ledger.transfer(account, { direction: "wallet_to_mb", amount: "1" }, "wire-return", NOW + 100)).transactions[0];
      const signed = parseSignedUserOperation(rawOperation, awaiting.signatureRequest);
      expect(signed.hash).toBe(USER_OP);
      ledger.submitUserOperation(account, awaiting.id, signed.hash, NOW + 200, signed.payload);
      const candidatesAtEvidence: unknown[] = [];
      options.outage = true;
      options.beforeEvidence = () => {
        candidatesAtEvidence.push(ledger!.db.prepare("SELECT candidate_tx_hash FROM transfers WHERE id=?").get(awaiting.id)?.candidate_tx_hash);
      };
      const pending = await ledger.advance(account, NOW + 300);
      expect(candidatesAtEvidence.length).toBeGreaterThan(0);
      expect(candidatesAtEvidence.every(hash => hash === BUNDLE)).toBe(true);
      expect(pending.transactions.find(tx => tx.id === awaiting.id)).toMatchObject({ txHash: null, settledAt: null });
      expect(pending.balances.walletReserved).toBe("1.00");
      expect(ledger.db.prepare("SELECT candidate_tx_hash FROM transfers WHERE id=?").get(awaiting.id)!.candidate_tx_hash).toBe(BUNDLE);
      if (archived) {
        ledger.db.prepare("INSERT INTO transfer_candidates(transfer_id, tx_hash) VALUES (?, ?)").run(awaiting.id, BUNDLE);
        ledger.db.prepare("UPDATE transfers SET candidate_tx_hash=? WHERE id=?").run(FALSE_HASH, awaiting.id);
      }
      ledger.close(); ledger = undefined;
      options.history = false;
      options.outage = false;
      options.beforeEvidence = undefined;
      const lookup = vi.fn(() => new Promise<null>(() => {}));
      options.lookup = lookup;
      ledger = syntheticLedger(path, provider());
      const settled = await ledger.advance(account, NOW + 10_000);
      expect(settled.transactions.find(tx => tx.id === awaiting.id)).toMatchObject({ status: success ? "confirmed" : "failed", txHash: BUNDLE });
      expect(settled.balances.walletReserved).toBe("0.00");
      expect(settled.balances.walletAvailable).toBe(success ? "0.00" : "1.00");
      expect(settled.reconciliation.balanced).toBe(true);
      expect(lookup).not.toHaveBeenCalled();
    } finally { ledger?.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([true, false])("retained evidence without dual quorum stays private until a deferred lookup completes, success=%s", async success => {
    const { options, calls } = wire(success);
    options.receiptOutage = true;
    const { promise: deferred, resolve: release } = Promise.withResolvers<null>();
    const { promise: lookupStarted, resolve: reachedLookup } = Promise.withResolvers<void>();
    options.lookup = () => { reachedLookup(); return deferred; };
    options.history = false;
    const persist = vi.fn();
    const observing = provider().observe({ ...operation(), candidateTxHash: BUNDLE }, NOW, persist);
    try {
      await lookupStarted;
      expect(calls.some(call => call.url === config.rpcUrl && call.method === "eth_getTransactionReceipt")).toBe(true);
    } finally { release(null); }
    const result = await observing;
    expect(result).toEqual({ status: "pending", candidateTxHash: BUNDLE });
    expect(result).not.toHaveProperty("txHash");
    expect(persist).not.toHaveBeenCalled();
  });

  it.each([
    { actualGasCost: "0xgg" }, { actualGasUsed: "0xgg" }, { nonce: "0xgg" },
    { receipt: { transactionHash: BUNDLE, blockNumber: "0xgg", gasUsed: "0xgg" } }, { logs: [{ logIndex: "0xgg" }] },
  ])("captures a raw locator without formatting unrelated fields: %j", async ancillary => {
    const { options } = wire(true);
    options.ancillary = ancillary;
    options.outage = true;
    const persist = vi.fn();
    await expect(provider().observe(operation(), NOW, persist)).resolves.toEqual({ status: "pending", candidateTxHash: BUNDLE });
    expect(persist).toHaveBeenCalledWith(BUNDLE);
  });

  it.each(["0x", "0x1234", `0x${"gg".repeat(32)}`, "", null, 17])("never persists a malformed locator: %s", async locator => {
    const { options } = wire(true);
    options.ancillary = { receipt: { transactionHash: locator } };
    const persist = vi.fn();
    await expect(provider().observe(operation(), NOW, persist)).rejects.toBeInstanceOf(Error);
    expect(persist).not.toHaveBeenCalled();
  });

  it("keeps a well-formed false locator private and never treats bundler claims as settlement", async () => {
    const { options } = wire(true);
    options.locator = FALSE_HASH;
    options.ancillary = {};
    const persist = vi.fn();
    const result = await provider().observe(operation(), NOW, persist);
    expect(result).toEqual({ status: "pending", candidateTxHash: FALSE_HASH });
    expect(result).not.toHaveProperty("txHash");
    expect(persist).toHaveBeenCalledWith(FALSE_HASH);
  });
});

describe("HTTP wire numeric quorum", () => {
  it.each([
    { kind: "direct confirmation", aa: false, success: true },
    { kind: "direct revert", aa: false, success: false },
    { kind: "AA confirmation", aa: true, success: true },
    { kind: "AA target failure", aa: true, success: false },
  ])("keeps $kind pending with one malformed HTTP reader in either position", async ({ aa, success }) => {
    const { options } = wire(success);
    options.directRevert = !aa && !success;
    const { publicClient, confirmationClient } = createSepoliaClients(config);
    const readers = [publicClient, confirmationClient] as const;
    const expected = {
      txHash: aa ? BUNDLE : SEED, token: TOKEN, from: aa ? USER : TREASURY,
      to: aa ? TREASURY : USER, units: 1_000_000n, chainId: 11155111,
      ...(aa ? { userOperation: { hash: USER_OP, sender: USER, entryPoint: ENTRY_POINT_V06 } } : {}),
    };
    await expect(verifyTransfer(readers, expected)).resolves.toMatchObject(success
      ? { status: "confirmed", blockNumber: 42n }
      : { status: "failed", failureEvidence: aa ? "user_operation" : "transaction" });
    for (const source of [config.rpcUrl, config.confirmationRpcUrl]) {
      for (const [method, fields] of [
        ["eth_getTransactionByHash", { gas: ["0x186a0"] }],
        ["eth_getTransactionByHash", { nonce: false }],
        ["eth_getTransactionByHash", { yParity: null }],
        ["eth_getTransactionByHash", { maxFeePerBlobGas: false }],
        ["eth_getTransactionReceipt", { gasUsed: ["0xc350"] }],
        ["eth_getTransactionReceipt", { cumulativeGasUsed: "50000" }],
        ["eth_getTransactionReceipt", { blobGasUsed: false }],
        ["eth_getBlockByNumber", { timestamp: ["0x6553f100"] }],
        ["eth_getBlockByNumber", { baseFeePerGas: false }],
      ] as const) {
        options.mutate = (url, requested, result) => url === source && requested === method
          ? { ...(result as object), ...fields } : result;
        await expect(verifyTransfer(readers, expected), `${source}.${method}`).resolves.toEqual({ status: "pending" });
      }
      if (aa || success) {
        options.mutate = (url, method, result) => {
          if (url !== source || method !== "eth_getTransactionReceipt") return result;
          const receipt = result as { logs: object[] };
          return { ...receipt, logs: receipt.logs.map(log => ({ ...log, transactionIndex: ["0x0"] })) };
        };
        await expect(verifyTransfer(readers, expected)).resolves.toEqual({ status: "pending" });
      }
      options.mutate = (url, method, result) => url === source && method === "eth_chainId" ? ["0xaa36a7"] : result;
      await expect(verifyTransfer(readers, expected)).resolves.toEqual({ status: "pending" });
    }
  });
});
