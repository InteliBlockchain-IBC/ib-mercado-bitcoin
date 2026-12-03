import { test, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { encodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSepoliaClients, encodeTransferCall, parseSignedUserOperation } from "../../src/lib/chain/index.ts";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { PrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";

const TOKEN = `0x${"11".repeat(20)}` as const;
const REPLACEMENT = `0x${"22".repeat(20)}` as const;
const USER = `0x${"33".repeat(20)}` as const;
const OWNER = `0x${"44".repeat(20)}` as const;
const KEY = `0x${"01".repeat(32)}` as const;
const TREASURY = privateKeyToAccount(KEY).address;
const NOW = 1_700_000_000_000;

function fixture(configuredToken: `0x${string}` = TOKEN) {
  const directory = mkdtempSync(join(tmpdir(), "token-admission-synthetic-"));
  const path = join(directory, "ledger.sqlite");
  const options = { primaryDown: false, code: "0x6000", decimals: 6, ack: "", lookupError: false };
  const calls: Array<{ host: string; method: string; token?: string }> = [];
  const atSend: Array<{ validated: number; attempts: number }> = [];
  let ledger: Ledger;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    // These requests are produced by the installed client, inside this synthetic fixture.
    const request = JSON.parse(String(init?.body)) as { id: number; method: string; params?: unknown[] };
    const host = new URL(String(input)).hostname;
    const { method, params = [] } = request;
    const target = params[0];
    const token = typeof target === "string" ? target : target && typeof target === "object" && "to" in target && typeof target.to === "string" ? target.to : undefined;
    calls.push({ host, method, token });
    if (host === "primary.example.test" && options.primaryDown) throw new Error("synthetic primary outage");
    if (method === "eth_getUserOperationReceipt" && options.lookupError) throw new Error("synthetic bundler lookup outage");
    let result: unknown;
    if (method === "eth_chainId") result = "0xaa36a7";
    else if (method === "eth_getCode") result = options.code;
    else if (method === "eth_call") result = encodeAbiParameters([{ type: "uint8" }], [options.decimals]);
    else if (method === "eth_getUserOperationReceipt") result = null;
    else if (method === "eth_sendUserOperation") {
      const row = ledger.db.prepare("SELECT token_contract_validated,broadcast_attempts FROM transfers WHERE user_op_hash=?").get(options.ack)!;
      atSend.push({ validated: Number(row.token_contract_validated), attempts: Number(row.broadcast_attempts) });
      result = options.ack;
    } else throw new Error(`unexpected synthetic method ${method}`);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), { headers: { "content-type": "application/json" } });
  }));
  const provider = (token: `0x${string}`) => new PrivyWalletProvider({ token, ...createSepoliaClients({
    rpcUrl: "https://primary.example.test/rpc", confirmationRpcUrl: "https://secondary.example.test/rpc",
    pimlicoApiKey: "synthetic-test-key", token, treasuryAddress: TREASURY, treasuryPrivateKey: KEY,
  }) });
  const open = (token: `0x${string}`) => syntheticLedger(path, provider(token));
  ledger = open(configuredToken);
  const opened = [ledger];
  onTestFinished(() => { for (const item of opened) { try { item.close(); } catch { /* restarted */ } } vi.unstubAllGlobals(); rmSync(directory, { recursive: true, force: true }); });
  ledger.requestCode("token-admission@example.test", NOW);
  const session = ledger.login("token-admission@example.test", "123456", NOW);
  const accountId = ledger.accountForSession(session.token, NOW)!;
  ledger.linkWallet(accountId, USER, OWNER);
  // Existing logical wallet funds; admission must check a replacement asset independently.
  ledger.db.prepare("UPDATE accounts SET custodial_cents=999000,wallet_cents=1000 WHERE id=?").run(accountId);
  const reopen = (token: `0x${string}` = REPLACEMENT) => { ledger.close(); ledger = open(token); opened.push(ledger); };
  const reserve = async () => (await ledger.transfer(accountId, { direction: "wallet_to_mb", amount: "1" }, "token-admission-return", NOW + 100)).transactions[0];
  const queue = async () => {
    const tx = await reserve();
    const raw = {
      sender: USER, nonce: "0x0", initCode: "0x", signature: "0x1234", paymasterAndData: "0x",
      callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1",
      callData: encodeFunctionData({ abi: parseAbi(["function execute(address target,uint256 value,bytes data)"]), functionName: "execute", args: [TOKEN, 0n, encodeTransferCall(TREASURY, 1_000_000n)] }),
    };
    const signed = parseSignedUserOperation(raw, tx.signatureRequest);
    options.ack = signed.hash;
    ledger.submitUserOperation(accountId, tx.id, signed.hash, NOW + 200, signed.payload);
    return { tx, signed };
  };
  return { get ledger() { return ledger; }, accountId, options, calls, atSend, reopen, reserve, queue };
}

test.each(["missing-code", "wrong-decimals"] as const)("real Sepolia validation rejects replacement admission with existing wallet funds: %s", async kind => {
  const f = fixture(REPLACEMENT);
  if (kind === "missing-code") f.options.code = "0x";
  else f.options.decimals = 18;
  const tx = await f.reserve();
  assert.equal(tx.status, "failed");
  assert.equal(tx.signatureRequest, null);
  assert.equal(tx.userOpHash, null);
  assert.equal(tx.settledAt, new Date(NOW + 100).toISOString());
  assert.equal(f.ledger.state(f.accountId).balances.walletAvailable, "10.00");
  assert.equal(f.ledger.state(f.accountId).balances.walletReserved, "0.00");
  assert.equal(Number(f.ledger.db.prepare("SELECT broadcast_attempts FROM transfers WHERE id=?").get(tx.id)!.broadcast_attempts), 0);
  assert.equal(f.calls.some(call => call.method === "eth_sendUserOperation"), false);
  assert.ok(f.calls.some(call => call.method === "eth_getCode" && call.token?.toLowerCase() === REPLACEMENT));
  assert.ok(f.calls.some(call => call.method === "eth_call" && call.token?.toLowerCase() === REPLACEMENT));
  assert.equal(f.ledger.state(f.accountId).reconciliation.balanced, true);
});

test("durably validated AA admission resumes through primary outage and ACK-only restarts without rereading the asset", async () => {
  const f = fixture(); const { tx } = await f.queue();
  assert.equal(Number(f.ledger.db.prepare("SELECT token_contract_validated FROM transfers WHERE id=?").get(tx.id)!.token_contract_validated), 1);
  assert.ok(!JSON.stringify(f.ledger.state(f.accountId)).includes("tokenValidated"));
  const checks = f.calls.filter(call => call.method === "eth_getCode" || call.method === "eth_call").length;
  f.options.primaryDown = true;
  for (const offset of [300, 4_300, 8_300]) {
    f.reopen();
    await f.ledger.advance(f.accountId, NOW + offset);
  }
  assert.deepEqual(f.atSend, [{ validated: 1, attempts: 1 }, { validated: 1, attempts: 2 }, { validated: 1, attempts: 3 }]);
  assert.equal(f.calls.filter(call => call.method === "eth_getCode" || call.method === "eth_call").length, checks);
  const state = f.ledger.state(f.accountId);
  assert.equal(state.transactions.find(item => item.id === tx.id)!.status, "unknown");
  assert.equal(state.transactions.find(item => item.id === tx.id)!.settledAt, null);
  assert.equal(state.balances.walletReserved, "1.00");
  assert.equal(state.reconciliation.balanced, true);
});

test.each(["outage", "missing-code", "wrong-decimals"] as const)("historical unvalidated AA checks the pinned asset before claim and persists successful provenance: %s", async kind => {
  const f = fixture(); const { tx, signed } = await f.queue();
  f.ledger.db.exec("ALTER TABLE transfers DROP COLUMN token_contract_validated");
  f.reopen();
  assert.equal(Number(f.ledger.db.prepare("SELECT token_contract_validated FROM transfers WHERE id=?").get(tx.id)!.token_contract_validated), 0);
  if (kind === "outage") f.options.primaryDown = true;
  if (kind === "missing-code") f.options.code = "0x";
  if (kind === "wrong-decimals") f.options.decimals = 18;
  f.options.lookupError = true;
  await f.ledger.advance(f.accountId, NOW + 300);
  const held = f.ledger.db.prepare("SELECT token_contract_validated,broadcast_attempts,signed_payload FROM transfers WHERE id=?").get(tx.id)!;
  assert.equal(Number(held.token_contract_validated), 0);
  assert.equal(Number(held.broadcast_attempts), 0);
  assert.equal(held.signed_payload, signed.payload);
  assert.equal(f.atSend.length, 0);
  assert.equal(f.ledger.state(f.accountId).balances.walletReserved, "1.00");
  f.options.primaryDown = false; f.options.code = "0x6000"; f.options.decimals = 6;
  f.reopen();
  await f.ledger.advance(f.accountId, NOW + 4_300);
  assert.deepEqual(f.atSend, [{ validated: 1, attempts: 1 }], "validation is durable before external send despite receipt lookup error");
  assert.ok(f.calls.filter(call => call.method === "eth_getCode").every(call => call.token?.toLowerCase() === TOKEN));
  f.options.primaryDown = true;
  f.reopen();
  await f.ledger.advance(f.accountId, NOW + 8_300);
  assert.deepEqual(f.atSend.at(-1), { validated: 1, attempts: 2 });
});
