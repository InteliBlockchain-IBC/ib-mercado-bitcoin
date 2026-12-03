import { describe, expect, test, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, keccak256, type PublicClient } from "viem";
import { encodeTransferCall, mockUsdcAbi, type ReceiptReader, type ReceiptTransaction, type TransferReceipt } from "../../src/lib/chain/index.ts";
import type { BridgeState } from "../../src/lib/domain/contracts.ts";
import { PrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { observeLedgerTransfer } from "../integration/observation.ts";
import { findTreasuryTransfer, sepoliaPublicClient } from "../integration/helpers.ts";
type Hex = `0x${string}`;

const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const TREASURY = "0x2222222222222222222222222222222222222222" as const;
const WALLET = "0x3333333333333333333333333333333333333333" as const;
const OWNER = "0x4444444444444444444444444444444444444444" as const;
const TX = `0x${"ab".repeat(32)}` as const;
const blockHash = (number: bigint) => `0x${number.toString(16).padStart(64, "0")}` as const;
const NOW = 1_700_000_000_000;

test("readonly integration validates independent HTTPS readers before construction without treasury credentials", async () => {
  vi.stubEnv("ALCHEMY_RPC_URL", "https://primary.example.test/rpc");
  vi.stubEnv("CONFIRMATION_RPC_URL", "https://confirmation.example.test/rpc");
  vi.stubEnv("TREASURY_PRIVATE_KEY", undefined);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xaa36a7" }), {
    headers: { "Content-Type": "application/json" },
  })));
  try {
    expect(await sepoliaPublicClient().getChainId()).toBe(11_155_111);
    vi.stubEnv("CONFIRMATION_RPC_URL", "https://PRIMARY.example.test:443/other");
    expect(() => sepoliaPublicClient()).toThrow();
    vi.stubEnv("CONFIRMATION_RPC_URL", "http://confirmation.example.test/rpc");
    expect(() => sepoliaPublicClient()).toThrow();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

test("historical selection keeps receipt block provenance and rejects results above its independently chosen safe bound", async () => {
  let blockNumber = 42n;
  let requestedThroughBlock: string | undefined;
  const client = {
    request: async (request: { params: { toBlock: string }[] }) => {
      requestedThroughBlock = request.params[0].toBlock;
      return { transfers: [{ hash: TX }] };
    },
    getTransactionReceipt: async () => ({
      blockNumber, blockHash: blockHash(blockNumber),
      logs: [{
        address: TOKEN,
        topics: encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer", args: { from: TREASURY, to: WALLET } }),
        data: encodeAbiParameters([{ type: "uint256" }], [10_000n]),
      }],
    }),
  } as unknown as PublicClient;
  // Oracle is the smaller of unequal source thresholds, not a verifier result.
  const primarySafe = 48n;
  const secondarySafe = 45n;
  const commonSafe = primarySafe < secondarySafe ? primarySafe : secondarySafe;
  expect(await findTreasuryTransfer(client, TOKEN, TREASURY, { throughBlock: commonSafe })).toEqual({
    txHash: TX, from: TREASURY, to: WALLET, value: 10_000n, blockNumber: 42n, blockHash: blockHash(42n),
  });
  expect(requestedThroughBlock).toBe("0x2d");
  blockNumber = 46n;
  await expect(findTreasuryTransfer(client, TOKEN, TREASURY, { throughBlock: commonSafe })).rejects.toThrow("além do limite histórico safe");
});

function fixture() {
  let now = NOW;
  let primarySafe = 41n;
  let confirmationSafe = 40n;
  let disagree = false;
  let status: TransferReceipt["status"] = "success";
  const transaction: ReceiptTransaction = {
    hash: TX, blockHash: blockHash(42n), blockNumber: 42n, transactionIndex: 0,
    from: TREASURY, to: TOKEN, input: encodeTransferCall(WALLET, 10_000n),
    nonce: 0, value: 0n, gas: 100_000n, chainId: 11155111,
    type: "eip1559", typeHex: "0x2", maxFeePerGas: 2n, maxPriorityFeePerGas: 1n,
    gasPrice: 2n, accessList: [], r: TX, s: blockHash(42n), v: 0n, yParity: 0,
  };
  const log = {
    address: TOKEN,
    topics: encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer", args: { from: TREASURY, to: WALLET } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }], [10_000n]),
    blockHash: blockHash(42n), blockNumber: 42n, transactionHash: TX,
    transactionIndex: 0, logIndex: 0, removed: false,
  };
  const bloom = new Uint8Array(256);
  for (const value of [log.address, ...log.topics]) {
    const digest = keccak256(value);
    for (let index = 0; index < 3; index += 1) {
      const bit = Number.parseInt(digest.slice(2 + index * 4, 6 + index * 4), 16) & 2047;
      bloom[255 - (bit >> 3)] |= 1 << (bit & 7);
    }
  }
  const reader = (secondary: boolean): ReceiptReader => ({
    getChainId: async () => 11155111,
    getTransaction: async () => transaction,
    getTransactionReceipt: async () => ({
      status, transactionHash: TX, blockHash: blockHash(42n), blockNumber: 42n,
      from: TREASURY, to: TOKEN, contractAddress: null, transactionIndex: 0, type: "eip1559",
      gasUsed: 50_000n, cumulativeGasUsed: 50_000n, effectiveGasPrice: 2n,
      logsBloom: status === "success" ? `0x${Buffer.from(bloom).toString("hex")}` : `0x${"00".repeat(256)}`,
      logs: status === "success" ? [log] : [],
    }),
    getBlock: async (args) => {
      const number = "blockTag" in args ? (secondary ? confirmationSafe : primarySafe) : args.blockNumber;
      return { number, hash: secondary && disagree && number === 45n ? blockHash(999n) : blockHash(number) };
    },
  });
  const ledger = syntheticLedger(":memory:", new PrivyWalletProvider({
    token: TOKEN,
    treasury: { address: TREASURY, prepareTransfer: async () => ({ txHash: TX, signedPayload: "0x1234" }) },
    publicClient: reader(false), confirmationClient: reader(true),
    userOperations: { getUserOperationReceipt: async () => null },
    broadcast: async () => {},
  }), { observationTimeoutMs: 120_000 });
  ledger.requestCode("observation@example.test", now);
  const session = ledger.login("observation@example.test", "123456", now);
  const account = ledger.accountForSession(session.token, now)!;
  ledger.linkWallet(account, WALLET, OWNER);
  return {
    ledger, account,
    clock: { now: () => now, sleep: async (ms: number) => { now += ms; } },
    safe: () => { primarySafe = 48n; confirmationSafe = 45n; },
    disagree: (value: boolean) => { disagree = value; },
    revert: () => { status = "reverted"; },
  };
}

function expectHold(state: BridgeState) {
  expect(["submitted", "unknown"]).toContain(state.transactions[0].status);
  expect(state.transactions[0].settledAt).toBeNull();
  expect(state.balances.custodialAvailable).toBe("9999.99");
  expect(state.balances.custodialReserved).toBe("0.01");
  expect(state.balances.walletAvailable).toBe("0.00");
  expect(state.balances.walletReserved).toBe("0.00");
  expect(state.reconciliation.balanced).toBe(true);
}

describe("bounded integration observation is not a settlement deadline", () => {
  test("an ACK below safe stays submitted when the external window is shorter than the ledger timeout, then settles once safe", async () => {
    const f = fixture();
    try {
      const initialState = await f.ledger.transfer(f.account, { direction: "mb_to_wallet", amount: "0.01" }, "observation-early-0001", f.clock.now());
      const operationId = initialState.transactions[0].id;
      const held = await observeLedgerTransfer({
        initialState, operationId, advance: () => f.ledger.advance(f.account, f.clock.now()),
        observationWindowMs: 20_000, pollMs: 4_000, clock: f.clock,
      });
      expect(held.kind).toBe("inconclusive");
      expect(f.clock.now() - NOW).toBe(20_000);
      expect(held.state.transactions[0].id).toBe(operationId);
      expect(held.state.transactions[0].status).toBe("submitted");
      expectHold(held.state);
      f.safe();
      const settled = await observeLedgerTransfer({
        initialState: held.state, operationId, advance: () => f.ledger.advance(f.account, f.clock.now()),
        observationWindowMs: 4_000, pollMs: 4_000, clock: f.clock,
      });
      expect(settled.kind).toBe("terminal");
      expect(settled.state.transactions[0].id).toBe(operationId);
      expect(settled.state.transactions[0].status).toBe("confirmed");
      expect(settled.state.transactions[0].txHash).toBe(TX);
      expect(settled.state.transactions[0].settledAt).not.toBeNull();
      expect(settled.state.balances.custodialAvailable).toBe("9999.99");
      expect(settled.state.balances.custodialReserved).toBe("0.00");
      expect(settled.state.balances.walletAvailable).toBe("0.01");
      expect(settled.state.balances.walletReserved).toBe("0.00");
      expect(settled.state.reconciliation.balanced).toBe(true);
    } finally { f.ledger.close(); }
  });

  test("holds beyond 180 seconds and the ledger observation timeout, then settles only at a canonical common-safe checkpoint", async () => {
    const f = fixture();
    try {
      const initialState = await f.ledger.transfer(f.account, { direction: "mb_to_wallet", amount: "0.01" }, "observation-hold-0001", f.clock.now());
      const operationId = initialState.transactions[0].id;
      const observe = (state = initialState, observationWindowMs = 184_000) => observeLedgerTransfer({
        initialState: state, operationId, advance: () => f.ledger.advance(f.account, f.clock.now()),
        observationWindowMs, pollMs: 4_000, clock: f.clock,
      });
      const held = await observe();
      expect(f.clock.now() - NOW).toBe(184_000);
      expect(held.kind).toBe("inconclusive");
      if (held.kind !== "inconclusive") throw new Error("Expected external observation hold");
      expect(held.reason).toBe("external_finality_observation_window_elapsed");
      expectHold(held.state);
      expect(held.state.transactions[0].status).toBe("unknown");

      f.safe();
      f.disagree(true);
      const conflicting = await observe(held.state, 4_000);
      expect(conflicting.kind).toBe("inconclusive");
      expectHold(conflicting.state);

      f.disagree(false);
      const settled = await observe(conflicting.state, 4_000);
      expect(settled.kind).toBe("terminal");
      if (settled.kind !== "terminal") throw new Error("Expected common-safe settlement");
      expect(settled.status).toBe("confirmed");
      expect(settled.state.transactions[0].status).toBe("confirmed");
      expect(settled.state.transactions[0].txHash).toBe(TX);
      expect(settled.state.transactions[0].settledAt).not.toBeNull();
      expect(settled.state.balances.custodialAvailable).toBe("9999.99");
      expect(settled.state.balances.custodialReserved).toBe("0.00");
      expect(settled.state.balances.walletAvailable).toBe("0.01");
      expect(settled.state.balances.walletReserved).toBe("0.00");
      expect(settled.state.reconciliation.balanced).toBe(true);
    } finally { f.ledger.close(); }
  });

  test("accepts canonical settlement observed exactly at the bounded deadline without oversleeping it", async () => {
    const f = fixture();
    try {
      const initialState = await f.ledger.transfer(f.account, { direction: "mb_to_wallet", amount: "0.01" }, "observation-boundary-0001", f.clock.now());
      const result = await observeLedgerTransfer({
        initialState, operationId: initialState.transactions[0].id,
        advance: () => f.ledger.advance(f.account, f.clock.now()),
        observationWindowMs: 183_001, pollMs: 4_000,
        clock: {
          now: f.clock.now,
          sleep: async (ms) => {
            await f.clock.sleep(ms);
            if (f.clock.now() - NOW === 183_001) f.safe();
          },
        },
      });
      expect(f.clock.now() - NOW).toBe(183_001);
      expect(result.kind).toBe("terminal");
      expect(result.state.transactions[0].status).toBe("confirmed");
      expect(result.state.balances.custodialReserved).toBe("0.00");
      expect(result.state.balances.walletAvailable).toBe("0.01");
    } finally { f.ledger.close(); }
  });

  test("an unsafe revert cannot refund after 180 seconds; only a corroborated common-safe revert is terminal failed", async () => {
    const f = fixture();
    try {
      const initialState = await f.ledger.transfer(f.account, { direction: "mb_to_wallet", amount: "0.01" }, "observation-revert-0001", f.clock.now());
      f.revert();
      const held = await observeLedgerTransfer({ initialState, operationId: initialState.transactions[0].id,
        advance: () => f.ledger.advance(f.account, f.clock.now()), observationWindowMs: 184_000, pollMs: 4_000, clock: f.clock });
      expect(held.kind).toBe("inconclusive");
      expect(f.clock.now() - NOW).toBe(184_000);
      expectHold(held.state);
      f.safe();
      const result = await observeLedgerTransfer({ initialState: held.state, operationId: initialState.transactions[0].id,
        advance: () => f.ledger.advance(f.account, f.clock.now()), observationWindowMs: 8_000, pollMs: 4_000, clock: f.clock });
      expect(result.kind).toBe("terminal");
      if (result.kind !== "terminal") throw new Error("Expected proven terminal failure");
      expect(result.status).toBe("failed");
      expect(result.state.transactions[0].status).toBe("failed");
      expect(result.state.balances.custodialAvailable).toBe("10000.00");
      expect(result.state.balances.custodialReserved).toBe("0.00");
      expect(result.state.balances.walletAvailable).toBe("0.00");
      expect(result.state.reconciliation.balanced).toBe(true);
    } finally { f.ledger.close(); }
  });
});
