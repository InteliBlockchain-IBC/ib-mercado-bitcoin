import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

type Access = { kind: string; path?: string; method?: string };
const ledgerId = "12345678-1234-4234-8234-123456789abc";
const token = `0x${"11".repeat(20)}`;
const account = `0x${"22".repeat(20)}`;
const owner = `0x${"33".repeat(20)}`;
const repository = process.cwd();
const hook = resolve("tests/poc/fixtures/windows-path-hook.mjs");
let directory: string;
let files: Record<string, string>;
let databases: Record<string, string>;
let beforeA: Buffer;
let beforeB: Buffer;
let databaseA: string;
let databaseB: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "windows selectors space "));
  databaseA = join(directory, "active A.sqlite");
  databaseB = join(directory, "copied B.sqlite");
  const db = new DatabaseSync(databaseA);
  db.exec(`CREATE TABLE ledger_mode(id INTEGER,mode TEXT);
    CREATE TABLE reservation_issuer(id INTEGER,ledger_id TEXT,mode TEXT);
    CREATE TABLE accounts(id TEXT,email TEXT,wallet_address TEXT,owner_address TEXT,wallet_cents INTEGER,wallet_reserved INTEGER,wallet_remainder INTEGER);
    CREATE TABLE transfers(account_id TEXT,direction TEXT,status TEXT,amount_units INTEGER,token_address TEXT,amount_cents INTEGER);
    INSERT INTO ledger_mode VALUES(1,'privy');`);
  db.prepare("INSERT INTO reservation_issuer VALUES(1,?,'privy')").run(ledgerId);
  db.prepare("INSERT INTO accounts VALUES('a','synthetic@example.test',?,?,1,0,0)").run(account, owner);
  db.prepare("INSERT INTO transfers VALUES('a','mb_to_wallet','confirmed',10000,?,1)").run(token);
  db.close();
  copyFileSync(databaseA, databaseB);
  const copied = new DatabaseSync(databaseB);
  copied.exec("UPDATE accounts SET wallet_cents=0; DELETE FROM transfers");
  copied.close();
  beforeA = readFileSync(databaseA); beforeB = readFileSync(databaseB);
  const profile = (databasePath: string) => ({ schema: "mbwb.poc.startup-profile.v1", mode: "production", databasePath, ledgerId, rpcUrl: "https://primary.invalid/rpc", confirmationRpcUrl: "https://secondary.invalid/rpc", tokenAddress: token, treasuryAddress: "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf" });
  files = {};
  for (const [virtual, databasePath] of [
    ["C:\\demo\\startup.json", "C:\\demo\\ledger.sqlite"],
    ["D:\\demo\\startup.json", "D:\\demo\\ledger.sqlite"],
    ["C:\\demo\\root-back.json", "\\demo\\ledger.sqlite"],
    ["C:\\demo\\root-forward.json", "/demo/ledger.sqlite"],
    ["\\\\server\\share\\startup.json", "\\\\server\\share\\ledger.sqlite"],
    ["\\\\?\\C:\\demo\\startup.json", "\\\\?\\C:\\demo\\ledger.sqlite"],
  ]) {
    const actual = join(directory, `${randomUUID()}.json`);
    writeFileSync(actual, JSON.stringify(profile(databasePath), null, 2).replaceAll("\n", "\r\n"));
    files[virtual] = actual;
  }
  databases = { "C:\\demo\\ledger.sqlite": databaseA, "D:\\demo\\ledger.sqlite": databaseB, "\\\\server\\share\\ledger.sqlite": databaseA, "\\\\?\\C:\\demo\\ledger.sqlite": databaseA };
});
afterAll(() => {
  try { expect(readFileSync(databaseA)).toEqual(beforeA); expect(readFileSync(databaseB)).toEqual(beforeB); }
  finally { rmSync(directory, { recursive: true, force: true }); }
});

function run(boundary: "launcher" | "reconcile", selector: string, drive: "C" | "D") {
  const access = join(directory, `${randomUUID()}.jsonl`);
  const script = resolve(repository, boundary === "launcher" ? "scripts/poc/with-startup-profile.mjs" : "scripts/poc/reconcile-onchain.mjs");
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, script, "--profile", selector, ...(boundary === "launcher" ? ["--", "preflight"] : [])], {
    cwd: directory, encoding: "utf8", timeout: 15000,
    env: { NODE_ENV: "production", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: directory,
      POC_TEST_WINDOWS_FILES: JSON.stringify(files), POC_TEST_WINDOWS_DATABASES: JSON.stringify(databases), POC_TEST_WINDOWS_DRIVE: drive, POC_TEST_WINDOWS_ACCESS: access,
      TREASURY_PRIVATE_KEY: "0x" + "0".repeat(63) + "1", PRIVY_APP_ID: "synthetic", PRIVY_APP_SECRET: "synthetic", PIMLICO_API_KEY: "synthetic" },
  });
  const accesses: Access[] = existsSync(access) ? readFileSync(access, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Access) : [];
  return { ...result, accesses };
}

for (const boundary of ["launcher", "reconcile"] as const) {
  describe(`fully qualified Windows paths at real ${boundary} CLI`, () => {
    for (const drive of ["C", "D"] as const) {
      it.each(["\\demo\\startup.json", "/demo/startup.json"])(`rejects rooted profile %s on current drive ${drive} before opening any profile`, selector => {
        const result = run(boundary, selector, drive);
        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.accesses).toEqual([]);
      });
      it.each(["C:\\demo\\root-back.json", "C:\\demo\\root-forward.json"])(`rejects rooted SQLite from %s on current drive ${drive} before database/RPC access`, selector => {
        const result = run(boundary, selector, drive);
        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.accesses).toEqual([{ kind: "profile", path: selector }]);
      });
    }
    it.each([
      { name: "drive C", selector: "C:\\demo\\startup.json", reconciliation: 1 },
      { name: "drive D", selector: "D:\\demo\\startup.json", reconciliation: 0 },
      { name: "UNC", selector: "\\\\server\\share\\startup.json", reconciliation: 1 },
      { name: "extended drive", selector: "\\\\?\\C:\\demo\\startup.json", reconciliation: 1 },
    ])("keeps valid $name selection independent of the current drive", ({ selector, reconciliation }) => {
      const result = run(boundary, selector, "D");
      expect(result.status, result.stdout + result.stderr).toBe(boundary === "launcher" ? 0 : reconciliation);
      expect(result.accesses).toContainEqual({ kind: "profile", path: selector });
      expect(result.accesses.some(entry => entry.kind === "database")).toBe(true);
      if (boundary === "launcher") expect(result.stdout).toContain("configuração local válida");
      else expect(result.stdout).toContain(reconciliation ? "DIVERGENTE" : "Ledger e Sepolia conciliados");
    });
  });
}
