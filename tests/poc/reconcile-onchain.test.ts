import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { PrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import type { Ledger } from "../../src/lib/domain/ledger.ts";
import { GET } from "../../src/app/api/[...path]/route.ts";

const cli = resolve("scripts/poc/reconcile-onchain.mjs");
const token = `0x${"34".repeat(20)}` as const;
const wallet = `0x${"56".repeat(20)}` as const;
const rpc = "https://synthetic.invalid/private-rpc-secret";
const otherToken = `0x${"78".repeat(20)}` as const;
const otherRpc = "https://other-synthetic.invalid/other-private-secret";
const ledgerId = "11111111-1111-4111-8111-111111111111";
const otherLedgerId = "22222222-2222-4222-8222-222222222222";
type CliResult = { status: number | null; stdout: string; stderr: string };
function spawnCli(directory: string, env: NodeJS.ProcessEnv): Promise<CliResult> {
  const { promise, resolve: resolveResult, reject } = Promise.withResolvers<CliResult>();
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(directory, "wire.mjs")).href, cli], {
    cwd: directory, env, timeout: 10_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.once("error", reject);
  child.once("close", (status) => resolveResult({ status, stdout, stderr }));
  return promise;
}
function database(path: string, divergent: boolean, storedMode: string | null = "privy", identity = ledgerId) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE accounts (id TEXT, email TEXT, wallet_address TEXT, owner_address TEXT, wallet_cents INTEGER, wallet_reserved INTEGER, wallet_remainder INTEGER);
    CREATE TABLE transfers (account_id TEXT, direction TEXT, status TEXT, amount_cents INTEGER);
    CREATE TABLE ledger_mode (id INTEGER PRIMARY KEY CHECK(id = 1), mode TEXT NOT NULL);
    CREATE TABLE reservation_issuer (id INTEGER PRIMARY KEY, ledger_id TEXT NOT NULL, mode TEXT NOT NULL);`);
  if (storedMode !== null) db.prepare("INSERT INTO ledger_mode (id, mode) VALUES (1, ?)").run(storedMode);
  db.prepare("INSERT INTO reservation_issuer VALUES (1, ?, 'privy')").run(identity);
  if (divergent) db.prepare("INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?)").run("a", "private-person@example.test", wallet, wallet, 1, 0, 0);
  db.close();
}
function snapshot(directory: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) for (const [key, value] of Object.entries(snapshot(join(directory, entry.name)))) result[`${entry.name}/${key}`] = value;
    else result[entry.name] = readFileSync(join(directory, entry.name)).toString("hex");
  }
  return result;
}
async function fixture(run: (directory: string, execute: (env?: Record<string, string | undefined>) => Promise<CliResult>) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "bridge-reconcile-"));
  mkdirSync(join(directory, "home"));
  mkdirSync(join(directory, "data"));
  database(join(directory, "data/bridge-sepolia.sqlite"), true);
  database(join(directory, "wrong.sqlite"), false, "privy", otherLedgerId);
  const preload = join(directory, "wire.mjs");
  writeFileSync(preload, `import fs from 'node:fs';
  import {basename} from 'node:path';
  import {syncBuiltinESMExports} from 'node:module';
  for (const method of ['existsSync', 'readFileSync', 'statSync']) {
    const original = fs[method];
    fs[method] = function(path, ...args) {
      if (basename(String(path)).startsWith('.env')) throw new Error('Implicit environment loading forbidden');
      return original.call(this, path, ...args);
    };
  }
  syncBuiltinESMExports();
  globalThis.fetch = async (input, options) => {
    console.log('WIRE_RPC_REQUEST');
    const allowedToken = String(input) === ${JSON.stringify(rpc)} ? ${JSON.stringify(token)}
      : String(input) === ${JSON.stringify(otherRpc)} ? ${JSON.stringify(otherToken)} : null;
    if (!allowedToken) throw new Error('Unexpected RPC');
    console.log(String(input) === ${JSON.stringify(rpc)} ? 'WIRE_TARGET_A' : 'WIRE_TARGET_B');
    const request = JSON.parse(options.body);
    let result;
    if (request.method === 'eth_chainId') result = '0xaa36a7';
    else if (request.method === 'eth_call' && request.params[0].to.toLowerCase() === allowedToken && request.params[0].data.toLowerCase() === '0x70a08231000000000000000000000000${wallet.slice(2)}') {
      result = '0x' + '0'.repeat(64);
      console.log('WIRE_BALANCE_OK');
    }
    else throw new Error('Unexpected financial request');
    return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result}), {headers:{'content-type':'application/json'}});
  };`);
  const execute = async (env: Record<string, string | undefined> = {}) => {
    const before = snapshot(directory);
    const result = await spawnCli(directory, {
      PATH: process.env.PATH, HOME: join(directory, "home"), NODE_ENV: "development", WALLET_PROVIDER: "privy",
      POC_RECONCILE_DATABASE_PATH: join(directory, "data/bridge-sepolia.sqlite"),
      POC_RECONCILE_LEDGER_ID: ledgerId, POC_RECONCILE_RPC_URL: rpc, POC_RECONCILE_TOKEN_ADDRESS: token, ...env,
    });
    expect(snapshot(directory)).toEqual(before);
    const output = result.stdout + result.stderr;
    for (const secret of [rpc, otherRpc, "private-person", "synthetic-secret", "synthetic-stored-mode-secret", "wrong.sqlite", "missing.sqlite", "empty.sqlite"]) expect(output).not.toContain(secret);
    return result;
  };
  try { await run(directory, execute); } finally { rmSync(directory, { recursive: true, force: true }); }
}
function expectDivergence(result: CliResult) {
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("WIRE_BALANCE_OK");
  expect(result.stdout).toContain("1 conta(s) DIVERGENTE(s)");
}
function expectRejected(result: CliResult) {
  expect(result.status).toBe(2);
  expect(result.stdout).toContain("FAIL");
  expect(result.stdout).not.toContain("Ledger e Sepolia conciliados");
  expect(result.stdout).not.toContain("WIRE_RPC_REQUEST");
  expect(result.stdout).not.toContain("WIRE_BALANCE_OK");
}
const settings = `WALLET_PROVIDER=privy\r\nALCHEMY_RPC_URL="${rpc}"\r\nMOCK_USDC_ADDRESS=${token}\r\nUNUSED_SECRET=synthetic-secret\r\n`;
describe("read-only reconciliation of an explicit startup target", () => {
  it.each(["development", "production", "test"] as const)("uses the retained %s target without reading mutable environment files", mode => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env"), settings + "MB_DATABASE_PATH=wrong.sqlite\r\n");
    writeFileSync(join(directory, `.env.${mode}.local`), settings.replace(rpc, otherRpc).replace(token, otherToken) + "MB_DATABASE_PATH=wrong.sqlite\r\n");
    expectDivergence(await execute({ NODE_ENV: mode }));
  }));
  it("ignores later runtime selector overrides and preserves paths with spaces", () => fixture(async (directory, execute) => {
    const path = join(directory, "startup database with spaces.sqlite");
    database(path, true);
    expectDivergence(await execute({
      POC_RECONCILE_DATABASE_PATH: path, MB_DATABASE_PATH: join(directory, "wrong.sqlite"),
      ALCHEMY_RPC_URL: otherRpc, MOCK_USDC_ADDRESS: otherToken,
    }));
  }));
  it.each([
    { label: "missing DB", env: { POC_RECONCILE_DATABASE_PATH: "" } },
    { label: "relative DB", env: { POC_RECONCILE_DATABASE_PATH: "data/bridge-sepolia.sqlite" } },
    { label: "missing identity", env: { POC_RECONCILE_LEDGER_ID: "" } },
    { label: "wrong identity", env: { POC_RECONCILE_LEDGER_ID: otherLedgerId } },
    { label: "invalid identity", env: { POC_RECONCILE_LEDGER_ID: "invalid" } },
    { label: "empty NODE_ENV", env: { NODE_ENV: "" } },
    { label: "invalid NODE_ENV", env: { NODE_ENV: "staging" } },
    { label: "simulated provider", env: { WALLET_PROVIDER: "simulated" } },
    { label: "missing provider", env: { WALLET_PROVIDER: "" } },
    { label: "missing RPC", env: { POC_RECONCILE_RPC_URL: "" } },
    { label: "insecure RPC", env: { POC_RECONCILE_RPC_URL: "http://synthetic.invalid" } },
    { label: "missing token", env: { POC_RECONCILE_TOKEN_ADDRESS: "" } },
    { label: "zero token", env: { POC_RECONCILE_TOKEN_ADDRESS: `0x${"0".repeat(40)}` } },
  ])("fails closed for $label", ({ env }) => fixture(async (_directory, execute) => expectRejected(await execute(env))));
  it("rejects an absent absolute database without creating it", () => fixture(async (directory, execute) => {
    expectRejected(await execute({ POC_RECONCILE_DATABASE_PATH: join(directory, "missing.sqlite") }));
    expect(readdirSync(directory)).not.toContain("missing.sqlite");
  }));
  it("does not infer a target from a valid current environment file", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings + "MB_DATABASE_PATH=wrong.sqlite\n");
    expectRejected(await execute({
      POC_RECONCILE_DATABASE_PATH: undefined, POC_RECONCILE_LEDGER_ID: undefined,
      POC_RECONCILE_RPC_URL: undefined, POC_RECONCILE_TOKEN_ADDRESS: undefined,
    }));
  }));
  it("fails closed when NODE_ENV is absent", () => fixture(async (directory) => {
    const before = snapshot(directory);
    const env = { HOME: join(directory, "home"), PATH: process.env.PATH, NODE_ENV: "test" as const };
    Reflect.deleteProperty(env, "NODE_ENV");
    expectRejected(await spawnCli(directory, env));
    expect(snapshot(directory)).toEqual(before);
  }));
  it.each([
    { label: "missing table", storedMode: null, schema: "missing" },
    { label: "missing id 1", storedMode: null, schema: "runtime" },
    { label: "binding at another id", storedMode: null, schema: "wrong-id" },
    { label: "simulated provider", storedMode: "simulated", schema: "runtime" },
    { label: "invalid provider", storedMode: "synthetic-stored-mode-secret", schema: "runtime" },
    { label: "empty provider", storedMode: "", schema: "runtime" },
    { label: "uppercase provider", storedMode: "Privy", schema: "runtime" },
    { label: "padded provider", storedMode: " privy ", schema: "runtime" },
  ])("rejects an empty ledger with $label before any RPC", ({ storedMode, schema }) => fixture(async (directory, execute) => {
    const path = join(directory, "empty.sqlite");
    database(path, false, storedMode);
    if (schema !== "runtime") {
      const db = new DatabaseSync(path);
      db.exec("DROP TABLE ledger_mode");
      if (schema === "wrong-id") db.exec("CREATE TABLE ledger_mode (id INTEGER PRIMARY KEY, mode TEXT NOT NULL); INSERT INTO ledger_mode VALUES (2, 'privy')");
      db.close();
    }
    const result = await execute({ POC_RECONCILE_DATABASE_PATH: path });
    expectRejected(result);
    expect(result.stdout).toContain("ledger_mode");
  }));
  it("does not certify an empty target with zero account comparisons", () => fixture(async (directory, execute) => {
    const result = await execute({
      POC_RECONCILE_DATABASE_PATH: join(directory, "wrong.sqlite"), POC_RECONCILE_LEDGER_ID: otherLedgerId,
    });
    expectRejected(result);
    expect(result.stdout).toContain("Nenhuma conta");
  }));
  it("can report a genuine scoped match without changing SQLite", () => fixture(async (directory, execute) => {
    const db = new DatabaseSync(join(directory, "data/bridge-sepolia.sqlite"));
    db.exec("UPDATE accounts SET wallet_cents = 0");
    db.close();
    const result = await execute();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WIRE_BALANCE_OK");
    expect(result.stdout).toContain("alvo explícito fornecido");
    expect(result.stdout).toContain(ledgerId);
  }));
  it("keeps a live app on A while changed files point at empty B; only explicit startup A is reconciled", () => fixture(async (directory, execute) => {
    const pathA = join(directory, "live A.sqlite");
    const provider = new PrivyWalletProvider({
      token, treasury: { address: otherToken, prepareTransfer: async () => { throw new Error("No treasury send in this test"); } },
      publicClient: {} as never, confirmationClient: {} as never,
      userOperations: { getUserOperationReceipt: async () => null }, validateTokenContract: async () => {},
    });
    const live = syntheticLedger(pathA, provider, { privyAppId: "synthetic-app" });
    try {
      live.db.exec("PRAGMA journal_mode=DELETE");
      const now = Date.now();
      live.requestCode("live-startup@example.test", now);
      const session = live.login("live-startup@example.test", "123456", now).token;
      const account = live.accountForSession(session, now)!;
      live.linkWallet(account, wallet, `0x${"90".repeat(20)}`);
      live.db.prepare("UPDATE accounts SET wallet_cents=1,custodial_cents=999999 WHERE id=?").run(account);
      await live.transfer(account, { direction: "wallet_to_mb", amount: "0.01" }, "live-startup", now);
      const startupIdentity = String(live.db.prepare("SELECT ledger_id FROM reservation_issuer WHERE id=1").get()!.ledger_id);
      const startup = {
        POC_RECONCILE_DATABASE_PATH: pathA, POC_RECONCILE_LEDGER_ID: startupIdentity,
        POC_RECONCILE_RPC_URL: rpc, POC_RECONCILE_TOKEN_ADDRESS: token,
      };
      const globals = globalThis as typeof globalThis & { mbBridgeLedger?: Ledger };
      const previous = globals.mbBridgeLedger;
      globals.mbBridgeLedger = live;
      const server = createServer(async (request, response) => {
        try {
          const result = await GET(new Request(`http://127.0.0.1${request.url}`, { headers: { cookie: request.headers.cookie ?? "" } }));
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(await result.text());
        } catch { response.writeHead(500); response.end(); }
      });
      try {
        const listening = Promise.withResolvers<void>();
        server.once("error", listening.reject);
        server.listen(0, "127.0.0.1", listening.resolve);
        await listening.promise;
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test listener");
        const state = async () => {
          const response = await fetch(`http://127.0.0.1:${address.port}/api/state`, { headers: { cookie: `mb_demo_session=${session}` } });
          expect(response.status).toBe(200);
          return response.json();
        };
        const before = await state();
        expect(before.balances.walletReserved).toBe("0.01");
        expect(before.transactions[0].signatureRequest.token.toLowerCase()).toBe(token);
        writeFileSync(join(directory, ".env.development.local"), settings.replace(rpc, otherRpc).replace(token, otherToken)
          + `MB_DATABASE_PATH=${join(directory, "wrong.sqlite")}\r\n`);
        expect((await state()).transactions[0].signatureRequest.token.toLowerCase()).toBe(token);
        expectRejected(await execute({
          POC_RECONCILE_DATABASE_PATH: undefined, POC_RECONCILE_LEDGER_ID: undefined,
          POC_RECONCILE_RPC_URL: undefined, POC_RECONCILE_TOKEN_ADDRESS: undefined,
        }));
        const result = await execute(startup);
        expectDivergence(result);
        expect(result.stdout).toContain(startupIdentity);
        expect(result.stdout).toContain("WIRE_TARGET_A");
        expect(result.stdout).not.toContain("WIRE_TARGET_B");
        expect((await state()).balances.walletReserved).toBe("0.01");
      } finally {
        server.closeAllConnections();
        const closed = Promise.withResolvers<void>();
        server.close(error => error ? closed.reject(error) : closed.resolve());
        await closed.promise;
        globals.mbBridgeLedger = previous;
      }
    } finally {
      live.close();
    }
  }));
});