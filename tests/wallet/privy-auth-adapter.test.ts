import { test, expect } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { PrivyClient } from "@privy-io/node";
import { createPrivyAuthAdapter } from "../../src/lib/wallet/privy-auth-adapter.ts";
import { resolveEmbeddedWalletAddress } from "../../src/lib/wallet/privy-wallet-provider.ts";

const appId = "synthetic-app";
const userId = "did:privy:synthetic-user";
const address = `0x${"ab".repeat(20)}`;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const verificationKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(overrides: Record<string, unknown> = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: "ES256", typ: "JWT" })}.${encode({ aud: appId, iss: "privy.io", sub: userId, iat: now, exp: now + 60, sid: "synthetic-session", ...overrides })}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const wallet = { type: "wallet", wallet_client_type: "privy", chain_type: "ethereum", address };
function setup(body: unknown = { id: userId, linked_accounts: [wallet] }, status = 200) {
  const requests: { url: string; method: string }[] = [];
  const client = new PrivyClient({
    appId, appSecret: "synthetic-secret-not-a-credential", jwtVerificationKey: verificationKey,
    maxRetries: 0,
    fetch: async (input, init) => {
      const url = String(input);
      expect(url).toBe(`https://api.privy.io/v1/users/${userId}`);
      requests.push({ url, method: init?.method ?? "GET" });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  });
  return { adapter: createPrivyAuthAdapter(client), requests };
}

test("real pinned SDK verifies synthetic ES256 claims and adapter translates snake_case to legacy interface", async () => {
  const { adapter, requests } = setup();
  expect(await adapter.verifyAuthToken(token())).toEqual({ userId });
  expect(requests).toEqual([]);
  expect(await adapter.getUser(userId)).toEqual({ linkedAccounts: [{ type: "wallet", walletClientType: "privy", chainType: "ethereum", address }] });
  expect(requests).toHaveLength(1);
  expect(await resolveEmbeddedWalletAddress(adapter, token())).toMatch(/^0x/);
});

test.each([
  { exp: 1 }, { aud: "another-app" }, { iss: "not-privy" }, { sub: "" }, { sub: " " }, { sid: null },
])("real SDK rejects invalid signed claims %j without looking up a user", async claims => {
  const { adapter, requests } = setup();
  await expect(resolveEmbeddedWalletAddress(adapter, token(claims))).rejects.toMatchObject({ code: "INVALID_PRIVY_TOKEN" });
  expect(requests).toEqual([]);
});

test("real SDK rejects wrong signature and malformed token without network", async () => {
  const { adapter, requests } = setup();
  const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  await expect(adapter.verifyAuthToken(token({}, other.privateKey))).rejects.toThrow();
  await expect(adapter.verifyAuthToken("synthetic-invalid-token")).rejects.toThrow();
  expect(requests).toEqual([]);
});

test.each([
  null, {}, { id: "did:privy:other", linked_accounts: [wallet] },
  { id: userId, linkedAccounts: [wallet] }, { id: userId, linked_accounts: null },
  { id: userId, linked_accounts: [null] },
  { id: userId, linked_accounts: [{ ...wallet, chain_type: 1 }] },
  { id: userId, linked_accounts: [{ ...wallet, wallet_client_type: true }] },
  { id: userId, linked_accounts: [{ ...wallet, walletClientType: "metamask" }] },
  { id: userId, linked_accounts: [{ ...wallet, chainType: "solana" }] },
  { id: userId, linked_accounts: [wallet], linkedAccounts: [] },
])("malformed or mixed-shape SDK response fails closed %j", async body => {
  await expect(setup(body).adapter.getUser(userId)).rejects.toThrow();
});

test("only server-fetched embedded Ethereum wallet can be selected", async () => {
  const { adapter } = setup({ id: userId, linked_accounts: [
    { type: "email", address: "fixture@example.com" },
    { ...wallet, wallet_client_type: "metamask" },
    { ...wallet, chain_type: "solana" },
  ] });
  await expect(resolveEmbeddedWalletAddress(adapter, token())).rejects.toMatchObject({ code: "EMBEDDED_WALLET_NOT_FOUND" });
});

test("SDK HTTP failures propagate rather than constructing an identity", async () => {
  await expect(setup({ error: "synthetic unavailable" }, 503).adapter.getUser(userId)).rejects.toThrow();
});
