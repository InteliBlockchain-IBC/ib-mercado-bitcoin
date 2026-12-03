import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";

const cli = resolve("scripts/poc/reconcile-onchain.mjs");
const token = `0x${"34".repeat(20)}`;
const wallet = `0x${"56".repeat(20)}`;
const rpc = "https://synthetic.invalid/private-rpc-secret";
function database(path: string, divergent: boolean) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE accounts (id TEXT, email TEXT, wallet_address TEXT, owner_address TEXT, wallet_cents INTEGER, wallet_reserved INTEGER, wallet_remainder INTEGER);
    CREATE TABLE transfers (account_id TEXT, direction TEXT, status TEXT, amount_cents INTEGER);`);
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
function fixture(run: (directory: string, execute: (env?: Record<string, string>) => SpawnSyncReturns<string>) => void) {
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
  const execute = (env: Record<string, string> = {}) => {
    const before = snapshot(directory);
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, cli], {
      cwd: directory, env: { PATH: process.env.PATH, HOME: join(directory, "home"), NODE_ENV: "development", ...env }, encoding: "utf8", timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(snapshot(directory)).toEqual(before);
    const output = result.stdout + result.stderr;
    for (const secret of [rpc, "private-person", "synthetic-secret", "wrong.sqlite", "missing.sqlite"]) expect(output).not.toContain(secret);
    return result;
  };
  try { run(directory, execute); } finally { rmSync(directory, { recursive: true, force: true }); }
}
function expectDivergence(result: SpawnSyncReturns<string>) {
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("WIRE_BALANCE_OK");
  expect(result.stdout).toContain("1 conta(s) DIVERGENTE(s)");
}
const settings = `WALLET_PROVIDER=privy\r\nALCHEMY_RPC_URL="${rpc}"\r\nMOCK_USDC_ADDRESS=${token}\r\nUNUSED_SECRET=synthetic-secret\r\n`;
describe("read-only reconciliation real CLI target selection", () => {
  for (const mode of ["development", "production", "test"]) {
    it(`uses ${mode} mode-local target instead of an empty wrong database`, () => fixture((directory, execute) => {
      writeFileSync(join(directory, ".env"), settings + "MB_DATABASE_PATH=wrong.sqlite\r\n");
      writeFileSync(join(directory, ".env.local"), "MB_DATABASE_PATH=wrong.sqlite\nALCHEMY_RPC_URL=https://wrong.invalid\n");
      writeFileSync(join(directory, `.env.${mode}.local`), settings + 'MB_DATABASE_PATH="  data/bridge-sepolia.sqlite  "\r\n');
      const result = execute({ NODE_ENV: mode });
      expectDivergence(result);
    }));
  }
  it("uses the application's cwd-relative privy default without a private key", () => fixture((directory, execute) => {
    writeFileSync(join(directory, ".env.development"), settings);
    expectDivergence(execute());
  }));
  it("honors shell DB, RPC and token over mode-local settings", () => fixture((directory, execute) => {
    writeFileSync(join(directory, ".env.production.local"), settings.replace(rpc, "https://wrong.invalid").replace(token, wallet) + "MB_DATABASE_PATH=wrong.sqlite\n");
    expectDivergence(execute({ NODE_ENV: "production", MB_DATABASE_PATH: `  ${join(directory, "data/bridge-sepolia.sqlite")}  `, ALCHEMY_RPC_URL: ` ${rpc} `, MOCK_USDC_ADDRESS: ` ${token} ` }));
  }));
  it("test mode ignores .env.local and honors .env.test", () => fixture((directory, execute) => {
    writeFileSync(join(directory, ".env.local"), settings + "MB_DATABASE_PATH=wrong.sqlite\n");
    writeFileSync(join(directory, ".env.test"), settings);
    expectDivergence(execute({ NODE_ENV: "test" }));
  }));
  it("fails closed for missing DB, missing/invalid mode and non-privy targets", () => fixture((directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings);
    const failures: Record<string, string>[] = [
      { MB_DATABASE_PATH: "missing.sqlite" }, { NODE_ENV: "" }, { NODE_ENV: "staging" },
      { WALLET_PROVIDER: "simulated" }, { WALLET_PROVIDER: "" },
      { ALCHEMY_RPC_URL: "" }, { MOCK_USDC_ADDRESS: "" },
    ];
    for (const env of failures) {
      const result = execute(env);
      expect(result.status).toBe(2);
      expect(result.stdout).not.toContain("Ledger e Sepolia conciliados");
      expect(result.stdout).not.toContain("WIRE_BALANCE_OK");
    }
    const before = snapshot(directory);
    const missingModeEnv = { HOME: join(directory, "home"), PATH: process.env.PATH, NODE_ENV: "test" as const };
    Reflect.deleteProperty(missingModeEnv, "NODE_ENV");
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(join(directory, "wire.mjs")).href, cli], { cwd: directory, env: missingModeEnv, encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(snapshot(directory)).toEqual(before);
  }));
  it("can report a genuine match without changing the SQLite", () => fixture((directory, execute) => {
    writeFileSync(join(directory, ".env.development.local"), settings);
    const db = new DatabaseSync(join(directory, "data/bridge-sepolia.sqlite"));
    db.exec("UPDATE accounts SET wallet_cents = 0");
    db.close();
    const result = execute();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WIRE_BALANCE_OK");
    expect(result.stdout).toContain("Ledger e Sepolia conciliados");
  }));
});