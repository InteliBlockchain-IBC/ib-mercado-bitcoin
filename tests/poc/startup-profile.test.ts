import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { privateKeyToAccount } from "viem/accounts";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { readStartupProfile, startupEnvironment, assertStartupLedger } from "../../scripts/poc/startup-profile.mjs";
import { startupCommand } from "../../scripts/poc/with-startup-profile.mjs";
import { readConfirmationRpcConfig } from "../../src/lib/chain/clients.ts";
import type { StartupProfile } from "../../scripts/poc/startup-profile.mjs";

export function syntheticProfile(directory: string): StartupProfile {
  return { schema: "mbwb.poc.startup-profile.v1", mode: "production", databasePath: join(directory, "ledger A.sqlite"), ledgerId: "12345678-1234-4234-8234-123456789abc", rpcUrl: "https://primary.invalid/private", confirmationRpcUrl: "https://secondary.invalid/private", tokenAddress: `0x${"34".repeat(20)}`, treasuryAddress: `0x${"56".repeat(20)}` };
}
describe("retained private startup profile", () => {
  it("reads paths with spaces and CRLF and overrides conflicting shell selectors", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile space "));
    try {
      const value = syntheticProfile(dir), path = join(dir, "startup private.json");
      writeFileSync(path, JSON.stringify(value, null, 2).replaceAll("\n", "\r\n"));
      const profile = readStartupProfile(path);
      const env = startupEnvironment(profile, { NODE_ENV: "development", WALLET_PROVIDER: "simulated", MB_DATABASE_PATH: "B", ALCHEMY_RPC_URL: "B", CONFIRMATION_RPC_URL: "B", MOCK_USDC_ADDRESS: "B", TREASURY_ADDRESS: "B", PORT: "3009" });
      expect(env).toMatchObject({ NODE_ENV: "production", WALLET_PROVIDER: "privy", MB_DATABASE_PATH: value.databasePath, ALCHEMY_RPC_URL: value.rpcUrl, CONFIRMATION_RPC_URL: value.confirmationRpcUrl, MOCK_USDC_ADDRESS: value.tokenAddress, TREASURY_ADDRESS: value.treasuryAddress, PORT: "3009" });
      expect(startupCommand(["--profile", path, "--", "start"]).args.slice(-3)).toEqual(["start", "--hostname", "127.0.0.1"]);
      expect(() => startupCommand(["--profile", path, "--", "dev"])).toThrow();
      expect(() => startupCommand(["--profile", path, "--", "start", "--hostname", "0.0.0.0"])).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects invalid schemas and selectors without exposing private contents", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-invalid-"));
    try {
      const value = syntheticProfile(dir), path = join(dir, "profile.json");
      for (const change of [{ extra: "SECRET" }, { databasePath: "relative.sqlite" }, { ledgerId: value.ledgerId.toUpperCase() }, { tokenAddress: `0x${"00".repeat(20)}` }, { confirmationRpcUrl: "https://PRIMARY.invalid.:443/SECRET" }, { rpcUrl: "http://private.invalid/SECRET" }, { mode: "SECRET" }]) {
        writeFileSync(path, JSON.stringify({ ...value, ...change }));
        expect(() => readStartupProfile(path)).toThrow("Perfil de startup inválido ou indisponível.");
      }
      writeFileSync(path, '{"SECRET":');
      expect(() => readStartupProfile(path)).toThrow("Perfil de startup inválido ou indisponível.");
      expect(() => readStartupProfile("relative.json")).toThrow();
      expect(() => readStartupProfile(dir)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("matches the runtime RPC origin boundary for trailing DNS dots", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-rpc-origin-"));
    try {
      const path = join(dir, "profile.json");
      for (const [rpcUrl, confirmationRpcUrl, valid] of [
        ["https://same.invalid", "https://same.invalid../", false],
        ["https://same.invalid", "https://SAME.invalid...:443/private", false],
        ["https://same.invalid", "https://different.invalid../", true],
      ] as const) {
        writeFileSync(path, JSON.stringify({ ...syntheticProfile(dir), rpcUrl, confirmationRpcUrl }));
        const readRuntime = () => readConfirmationRpcConfig({ ALCHEMY_RPC_URL: rpcUrl, CONFIRMATION_RPC_URL: confirmationRpcUrl });
        if (valid) {
          expect(readRuntime()).toEqual({ rpcUrl, confirmationRpcUrl });
          expect(readStartupProfile(path)).toMatchObject({ rpcUrl, confirmationRpcUrl });
        } else {
          expect(readRuntime).toThrow("CONFIRMATION_RPC_URL deve ter origem distinta");
          expect(() => readStartupProfile(path)).toThrow("Perfil de startup inválido ou indisponível.");
        }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("launches the real preflight with pinned selectors and rejects wrong identity before the child", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-launch space "));
    const value = syntheticProfile(dir);
    const key = `0x${"12".repeat(32)}` as const;
    value.treasuryAddress = privateKeyToAccount(key).address;
    const path = join(dir, "private profile.json"), db = new DatabaseSync(value.databasePath);
    try {
      db.exec("CREATE TABLE ledger_mode(id INTEGER,mode TEXT); CREATE TABLE reservation_issuer(id INTEGER,ledger_id TEXT,mode TEXT)");
      db.exec("INSERT INTO ledger_mode VALUES(1,'privy')");
      db.prepare("INSERT INTO reservation_issuer VALUES(1,?,'privy')").run(value.ledgerId);
      writeFileSync(path, JSON.stringify(value));
      const run = () => spawnSync(process.execPath, [resolve("scripts/poc/with-startup-profile.mjs"), "--profile", path, "--", "preflight"], {
        cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "development", WALLET_PROVIDER: "invalid-B",
          MOCK_USDC_ADDRESS: "invalid-B", ALCHEMY_RPC_URL: "invalid-B", CONFIRMATION_RPC_URL: "invalid-B",
          TREASURY_ADDRESS: "invalid-B", TREASURY_PRIVATE_KEY: key, PRIVY_APP_ID: "synthetic", PRIVY_APP_SECRET: "synthetic", PIMLICO_API_KEY: "synthetic" },
      });
      const success = run();
      expect(success.status).toBe(0);
      expect(success.stdout).toContain("configuração local válida");
      db.exec("UPDATE reservation_issuer SET ledger_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'");
      const rejected = run();
      expect(rejected.status).toBe(2);
      expect(rejected.stdout).not.toContain("Preflight:");
      for (const output of [success.stdout + success.stderr, rejected.stdout + rejected.stderr]) {
        expect(output).not.toContain(key);
        expect(output).not.toContain(value.rpcUrl);
        expect(output).not.toContain("invalid-B");
      }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("validates existing mode and issuer identity without writing or requiring private keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-binding-"));
    const profile = syntheticProfile(dir), db = new DatabaseSync(profile.databasePath);
    try {
      db.exec("CREATE TABLE ledger_mode(id INTEGER,mode TEXT); CREATE TABLE reservation_issuer(id INTEGER,ledger_id TEXT,mode TEXT)");
      db.prepare("INSERT INTO ledger_mode VALUES(1,?)").run("privy");
      db.prepare("INSERT INTO reservation_issuer VALUES(1,?,?)").run(profile.ledgerId, "privy");
      const before = db.prepare("SELECT total_changes() AS n").get();
      expect(() => assertStartupLedger(db, profile)).not.toThrow();
      expect(() => assertStartupLedger(db, { ...profile, ledgerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" })).toThrow();
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
      db.exec("UPDATE ledger_mode SET mode='simulated'");
      expect(() => assertStartupLedger(db, profile)).toThrow();
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
