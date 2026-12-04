import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it, expect, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { bindReservationIssuer } from "../../src/lib/domain/reservation-store.ts";
import { startupCommand } from "../../scripts/poc/with-startup-profile.mjs";
import { loadEnvFiles } from "../../scripts/poc/script-env.mjs";

import type * as ChainModule from "../../src/lib/chain/index.ts";
// Only the network/signing transport is replaced, not the runtime provider/config/bootstrap.
vi.mock("../../src/lib/chain/index.ts", async (original) => {
  const actual = await original<typeof ChainModule>();
  let sends = 0;
  return { ...actual, createSepoliaClients: (config: { treasuryAddress: string }) => ({
    treasury: { address: config.treasuryAddress, prepareTransfer: async () => ({ txHash: `0x${String(++sends).padStart(64, "0")}` }) },
    publicClient: {}, confirmationClient: {}, userOperations: {},
  }) };
});

it("retains A at the actual production bootstrap and new signed reservation after conflicting B files/shell and restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "production profile space "));
  const saved = { ...process.env };
  const globalLedger = globalThis as typeof globalThis & { mbBridgeLedger?: { close(): void } };
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privatePath = join(directory, "issuer private.pem"), publicPath = join(directory, "issuer public.pem");
    writeFileSync(privatePath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(publicPath, publicKey.export({ type: "spki", format: "pem" }));
    const databasePath = join(directory, "ledger A.sqlite"), db = new DatabaseSync(databasePath);
    const { ledgerId } = bindReservationIssuer(db, publicKey, "privy"); db.close();
    const key = `0x${"12".repeat(32)}` as const;
    const profile = { schema: "mbwb.poc.startup-profile.v1", mode: "production", databasePath, ledgerId, rpcUrl: "https://primary-a.invalid", confirmationRpcUrl: "https://secondary-a.invalid", tokenAddress: `0x${"34".repeat(20)}`, treasuryAddress: privateKeyToAccount(key).address };
    const path = join(directory, "retained A.json");
    writeFileSync(path, JSON.stringify(profile, null, 2).replaceAll("\n", "\r\n"));
    writeFileSync(join(directory, ".env.production.local"), `WALLET_PROVIDER=simulated\r\nMB_DATABASE_PATH=${join(directory, "B.sqlite")}\r\nMOCK_USDC_ADDRESS=0x${"99".repeat(20)}\r\nALCHEMY_RPC_URL=https://b.invalid\r\nCONFIRMATION_RPC_URL=https://b.invalid\r\n`);
    // Test intentionally exercises provider module registration before real bootstrap.
    await import("../../src/lib/wallet/privy-wallet-provider.ts");
    const { getLedger } = await import("../../src/lib/domain/ledger.ts");
    for (const [index, command] of ["start", "start"].entries()) {
      const launch = startupCommand(["--profile", path, "--", command], { ...saved, NODE_ENV: "development", WALLET_PROVIDER: "simulated", MB_DATABASE_PATH: join(directory, "B.sqlite"), MOCK_USDC_ADDRESS: `0x${"99".repeat(20)}`, ALCHEMY_RPC_URL: "https://shell-b.invalid", CONFIRMATION_RPC_URL: "https://shell-b.invalid", TREASURY_PRIVATE_KEY: key, PIMLICO_API_KEY: "synthetic", PRIVY_APP_ID: "synthetic", PRIVY_APP_SECRET: "synthetic", MB_RESERVATION_SIGNING_KEY_PATH: privatePath, MB_RESERVATION_VERIFY_KEY_PATH: publicPath });
      Object.assign(process.env, launch.env);
      loadEnvFiles({ directory, mode: "production" });
      const ledger = getLedger();
      ledger.requestCode("synthetic@example.invalid");
      const login = ledger.login("synthetic@example.invalid", "123456");
      const id = ledger.accountForSession(login.token)!;
      ledger.linkWallet(id, `0x${"78".repeat(20)}`, `0x${"90".repeat(20)}`);
      await ledger.transfer(id, { direction: "mb_to_wallet", amount: "1.00" }, `profile-${index}`);
      expect(ledger.state(id).mode).toBe("privy");
      expect(ledger.reservations.ledgerId).toBe(ledgerId);
      const rows = ledger.db.prepare("SELECT token_address FROM transfers").all();
      expect(rows.every(row => row.token_address === profile.tokenAddress)).toBe(true);
      const capture = JSON.parse(String(ledger.db.prepare("SELECT capture FROM reservation_evidence LIMIT 1").get()!.capture));
      expect(capture.context[1]).toBe(ledgerId);
      expect(capture.context[7]).toBe(profile.tokenAddress);
      ledger.close(); delete globalLedger.mbBridgeLedger;
    }
    const dbA = new DatabaseSync(databasePath, { readOnly: true });
    try { expect(dbA.prepare("SELECT count(*) AS n FROM transfers").get()!.n).toBe(2); } finally { dbA.close(); }
  } finally {
    globalLedger.mbBridgeLedger?.close(); delete globalLedger.mbBridgeLedger;
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    rmSync(directory, { recursive: true, force: true });
  }
});
