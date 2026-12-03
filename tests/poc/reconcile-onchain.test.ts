import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";

const cli = resolve("scripts/poc/reconcile-onchain.mjs");
const token = `0x${"34".repeat(20)}`;
const wallet = `0x${"56".repeat(20)}`;
const rpc = "https://synthetic.invalid/private-rpc-secret";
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
function database(path: string, divergent: boolean, storedMode: string | null = "privy") {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE accounts (id TEXT, email TEXT, wallet_address TEXT, owner_address TEXT, wallet_cents INTEGER, wallet_reserved INTEGER, wallet_remainder INTEGER);
    CREATE TABLE transfers (account_id TEXT, direction TEXT, status TEXT, amount_cents INTEGER);
    CREATE TABLE ledger_mode (id INTEGER PRIMARY KEY CHECK(id = 1), mode TEXT NOT NULL);`);
  if (storedMode !== null) db.prepare("INSERT INTO ledger_mode (id, mode) VALUES (1, ?)").run(storedMode);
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
  database(join(directory, "wrong.sqlite"), false);
  const preload = join(directory, "wire.mjs");
  writeFileSync(preload, `import fs from 'node:fs';
  import {basename, dirname, resolve} from 'node:path';
  import {syncBuiltinESMExports} from 'node:module';
  for (const method of ['existsSync', 'readFileSync', 'statSync']) {
    const original = fs[method];
    fs[method] = function(path, ...args) {
      if (basename(String(path)).startsWith('.env') && dirname(resolve(String(path))) !== ${JSON.stringify(directory)}) throw new Error('Outside synthetic environment');
      return original.call(this, path, ...args);
    };
  }
  syncBuiltinESMExports();
  globalThis.fetch = async (input, options) => {
    console.log('WIRE_RPC_REQUEST');
    if (String(input) !== ${JSON.stringify(rpc)}) throw new Error('Unexpected RPC');
    const request = JSON.parse(options.body);
    let result;
    if (request.method === 'eth_chainId') result = '0xaa36a7';
    else if (request.method === 'eth_call' && request.params[0].to.toLowerCase() === ${JSON.stringify(token)} && request.params[0].data.toLowerCase() === '0x70a08231000000000000000000000000${wallet.slice(2)}') {
      result = '0x' + '0'.repeat(64);
      console.log('WIRE_BALANCE_OK');
    }
    else throw new Error('Unexpected financial request');
    return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result}), {headers:{'content-type':'application/json'}});
  };`);
  const execute = async (env: Record<string, string | undefined> = {}) => {
    const before = snapshot(directory);
    const result = await spawnCli(directory, { PATH: process.env.PATH, HOME: join(directory, "home"), NODE_ENV: "development", ...env });
    expect(snapshot(directory)).toEqual(before);
    const output = result.stdout + result.stderr;
    for (const secret of [rpc, "private-person", "synthetic-secret", "synthetic-stored-mode-secret", "wrong.sqlite", "missing.sqlite", "empty.sqlite"]) expect(output).not.toContain(secret);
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
describe("read-only reconciliation real CLI target selection", () => {
  for (const mode of ["development", "production", "test"]) {
    it(`uses ${mode} mode-local target instead of an empty wrong database`, () => fixture(async (directory, execute) => {
      writeFileSync(join(directory, ".env"), settings + "MB_DATABASE_PATH=wrong.sqlite\r\n");
      writeFileSync(join(directory, ".env.local"), "MB_DATABASE_PATH=wrong.sqlite\nALCHEMY_RPC_URL=https://wrong.invalid\n");
      writeFileSync(join(directory, `.env.${mode}.local`), settings + 'MB_DATABASE_PATH="  data/bridge-sepolia.sqlite  "\r\n');
      const result = await execute({ NODE_ENV: mode });
      expectDivergence(result);
    }));
  }
  it("uses the application's cwd-relative privy default without a private key", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.development"), settings);
    expectDivergence(await execute());
  }));
  it("honors shell DB, RPC and token over mode-local settings", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.production.local"), settings.replace(rpc, "https://wrong.invalid").replace(token, wallet) + "MB_DATABASE_PATH=wrong.sqlite\n");
    expectDivergence(await execute({ NODE_ENV: "production", MB_DATABASE_PATH: `  ${join(directory, "data/bridge-sepolia.sqlite")}  `, ALCHEMY_RPC_URL: ` ${rpc} `, MOCK_USDC_ADDRESS: ` ${token} ` }));
  }));
  it("test mode ignores .env.local and honors .env.test", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.local"), settings + "MB_DATABASE_PATH=wrong.sqlite\n");
    writeFileSync(join(directory, ".env.test"), settings);
    expectDivergence(await execute({ NODE_ENV: "test" }));
  }));
  it.each([
    { label: "missing DB", env: { MB_DATABASE_PATH: "missing.sqlite" } },
    { label: "empty NODE_ENV", env: { NODE_ENV: "" } },
    { label: "invalid NODE_ENV", env: { NODE_ENV: "staging" } },
    { label: "simulated provider", env: { WALLET_PROVIDER: "simulated" } },
    { label: "missing provider", env: { WALLET_PROVIDER: "" } },
    { label: "missing RPC", env: { ALCHEMY_RPC_URL: "" } },
    { label: "missing token", env: { MOCK_USDC_ADDRESS: "" } },
  ])("fails closed for $label", ({ env }) => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings);
    expectRejected(await execute(env));
  }));
  it("fails closed when NODE_ENV is absent", () => fixture(async (directory) => {
    writeFileSync(join(directory, ".env.development.local"), settings);
    const before = snapshot(directory);
    const missingModeEnv = { HOME: join(directory, "home"), PATH: process.env.PATH, NODE_ENV: "test" as const };
    Reflect.deleteProperty(missingModeEnv, "NODE_ENV");
    const result = await spawnCli(directory, missingModeEnv);
    expectRejected(result);
    expect(result.stdout).toContain("NODE_ENV explícito obrigatório");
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
    writeFileSync(join(directory, ".env.development.local"), settings + "MB_DATABASE_PATH=empty.sqlite\n");
    const result = await execute();
    expectRejected(result);
    expect(result.stdout).toContain("ledger_mode");
  }));
  it("rejects the zero token on an empty privy ledger without optional treasury", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings + "MB_DATABASE_PATH=wrong.sqlite\n");
    const result = await execute({ MOCK_USDC_ADDRESS: `0x${"0".repeat(40)}` });
    expectRejected(result);
    expect(result.stdout).toContain("MOCK_USDC_ADDRESS");
  }));
  it("can reconcile an empty ledger genuinely bound to privy without optional treasury", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings + "MB_DATABASE_PATH=wrong.sqlite\n");
    const result = await execute();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WIRE_RPC_REQUEST");
    expect(result.stdout).not.toContain("WIRE_BALANCE_OK");
    expect(result.stdout).toContain("saldos da tesouraria não consultados");
    expect(result.stdout).toContain("Contas com smart account vinculada (0)");
    expect(result.stdout).toContain("Ledger e Sepolia conciliados");
  }));
  it("can report a genuine match without changing the SQLite", () => fixture(async (directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings);
    const db = new DatabaseSync(join(directory, "data/bridge-sepolia.sqlite"));
    db.exec("UPDATE accounts SET wallet_cents = 0");
    db.close();
    const result = await execute();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WIRE_BALANCE_OK");
    expect(result.stdout).toContain("Ledger e Sepolia conciliados");
  }));
});