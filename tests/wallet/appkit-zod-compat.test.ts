import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import corpus from "../fixtures/dependencies/appkit-wallet-1.8.19-zod3.json";
import boundaries from "../fixtures/dependencies/appkit-wallet-1.8.19-boundaries-zod3.json";

// Package exports hide these schemas. Intentionally exercise the exact published runtime file.
const wallet = await import(pathToFileURL(resolve("node_modules/@reown/appkit-wallet/dist/esm/src/W3mFrameSchema.js")).href);
const constants = await import(pathToFileURL(resolve("node_modules/@reown/appkit-wallet/dist/esm/src/W3mFrameConstants.js")).href);
function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") {
    if ("$undefined" in value) return undefined;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  }
  return value;
}

test.each([
  { label: "original schema-derived cases", fixtures: corpus, count: 5011 },
  { label: "additional invalid and frontier cases", fixtures: boundaries, count: 4516 },
])("independent Zod3 oracle: $label preserves acceptance and normalized output", ({ fixtures, count }) => {
  expect(fixtures).toHaveLength(count);
  const differences = fixtures.flatMap(fixture => {
    const schema = fixture.name.startsWith("W3mFrameSchema.") ? wallet.W3mFrameSchema[fixture.name.split(".")[1]] : wallet[fixture.name];
    const result = schema.safeParse(decode(fixture.input));
    const actual = result.success ? { success: true, data: result.data } : { success: false };
    return JSON.stringify(actual, (_key, value) => value === undefined ? { $undefined: true } : value)
      === JSON.stringify(fixture.expected) ? [] : [{ name: fixture.name, input: fixture.input, actual, expected: fixture.expected }];
  });
  expect(differences).toEqual([]);
});

test("independently reproduced absent arbitrary RPC fields remain optional", () => {
  expect(wallet.WalletGetAssetsRequest.parse({ method: "wallet_getAssets" })).toEqual({ method: "wallet_getAssets" });
  expect(wallet.WalletRevokePermissionsRequest.parse({ method: "wallet_revokePermissions" })).toEqual({ method: "wallet_revokePermissions" });
  expect(wallet.W3mFrameSchema.frameEvent.parse({ type: constants.W3mFrameConstants.FRAME_RPC_REQUEST_SUCCESS })).toEqual({ type: constants.W3mFrameConstants.FRAME_RPC_REQUEST_SUCCESS });
});

test.each([undefined, null, false, 0, "", [], {}, { method: "eth_call" }, { method: "eth_call", params: {} }, { method: "eth_call", params: null }])("invalid RPC request %j rejects with consumer-readable error", input => {
  const result = wallet.RpcEthCall.safeParse(input);
  expect(result.success).toBe(false);
  expect(typeof result.error.message).toBe("string");
  expect(result.error.message.length).toBeGreaterThan(0);
  expect(Array.isArray(result.error.issues)).toBe(true);
  expect(() => wallet.RpcEthCall.parse(input)).toThrow();
});

test("validation of nested fields, literals, unknown-key stripping and email boundaries remains active", () => {
  expect(wallet.AppConnectEmailRequest.safeParse({ email: "invalid" }).success).toBe(false);
  expect(wallet.AppConnectEmailRequest.safeParse({ email: ".fixture@example.com" }).success).toBe(false);
  expect(wallet.AppConnectEmailRequest.safeParse({ email: "fixture..test@example.com" }).success).toBe(false);
  expect(wallet.AppConnectEmailRequest.parse({ email: "fixture+tag@example.com", untrusted: "drop" })).toEqual({ email: "fixture+tag@example.com" });
  expect(wallet.FrameUpdateEmailSecondaryOtpResponse.safeParse({ newEmail: "a'b@example.com" }).success).toBe(false);
  expect(wallet.WalletSendCallsRequest.safeParse({ method: "wallet_sendCalls", params: [{ calls: [{ to: "not-hex" }] }] }).success).toBe(false);
  expect(wallet.AppSwitchNetworkRequest.safeParse({ chainId: NaN }).success).toBe(false);
  expect(wallet.AppSwitchNetworkRequest.safeParse({ chainId: Infinity }).success).toBe(false);
  expect(wallet.AppSwitchNetworkRequest.parse({ chainId: 0, extra: true })).toEqual({ chainId: 0 });
  expect(wallet.AppSwitchNetworkRequest.parse({ chainId: Number.MAX_SAFE_INTEGER })).toEqual({ chainId: Number.MAX_SAFE_INTEGER });
  expect(wallet.W3mFrameSchema.frameEvent.safeParse({ type: "UNKNOWN_EVENT" }).success).toBe(false);
  expect(wallet.W3mFrameSchema.frameEvent.safeParse({ type: constants.W3mFrameConstants.FRAME_RPC_REQUEST_ERROR, payload: {} }).success).toBe(false);
});

test("actual AppKit event consumer only requires success/data and error.message", async () => {
  const source = await readFile("node_modules/@reown/appkit-wallet/dist/esm/src/W3mFrame.js", "utf8");
  expect(source).toContain("frameEvent.error.message");
  expect(source).toContain("appEvent.error.message");
  expect(source).not.toMatch(/\.error\.errors\b/);
});
