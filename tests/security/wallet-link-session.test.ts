import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import type { BridgeState } from "../../src/lib/domain/contracts.ts";
import { simulatedWalletProvider } from "../../src/lib/wallet/wallet-provider.ts";

const resolveLinked = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/wallet/privy-wallet-provider.ts", () => ({
  getPrivyAuthClient: () => ({}),
  getSmartAccountDeriver: () => vi.fn(),
  resolveLinkedSmartAccount: resolveLinked,
}));
import { GET, POST } from "../../src/app/api/[...path]/route.ts";

const SMART = `0x${"ab".repeat(20)}`;
const OWNER = `0x${"cd".repeat(20)}`;
const globalLedger = globalThis as typeof globalThis & { mbBridgeLedger?: Ledger };
let ledger: Ledger;

beforeEach(() => {
  ledger = new Ledger(":memory:", {
    mode: "privy",
    activate: simulatedWalletProvider.activate.bind(simulatedWalletProvider),
    route: simulatedWalletProvider.route.bind(simulatedWalletProvider),
    submit: simulatedWalletProvider.submit.bind(simulatedWalletProvider),
    observe: simulatedWalletProvider.observe.bind(simulatedWalletProvider),
    signatureRequest: simulatedWalletProvider.signatureRequest.bind(simulatedWalletProvider),
  });
  globalLedger.mbBridgeLedger = ledger;
  resolveLinked.mockReset();
  resolveLinked.mockResolvedValue({ smartAccount: SMART, ownerAddress: OWNER });
});
afterEach(() => { ledger.close(); delete globalLedger.mbBridgeLedger; });

function login(email = "link-session@example.test") {
  ledger.requestCode(email);
  const login = ledger.login(email, "123456");
  return { token: login.token, accountId: ledger.accountForSession(login.token)! };
}
function request(path: string, token: string, body?: unknown) {
  return new Request(`http://127.0.0.1:3000${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie: `mb_demo_session=${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function state(token: string): Promise<BridgeState> {
  return (await GET(request("/api/state", token))).json();
}
async function link(token: string, expectedSessionId: unknown) {
  return POST(request("/api/wallet/link", token, { privyAccessToken: "synthetic-token", expectedSessionId }));
}

test("HTTP and SSE carry a stable non-authenticating reference to the exact session", async () => {
  const a = login();
  const first = await state(a.token);
  expect(first.sessionId).toMatch(/^[a-f0-9]{64}$/);
  expect(first.sessionId).not.toBe(a.token);
  expect(first.sessionId).not.toBe(createHash("sha256").update(a.token).digest("hex"));
  expect((await state(a.token)).sessionId).toBe(first.sessionId);
  const b = login();
  expect((await state(b.token)).sessionId).not.toBe(first.sessionId);
  expect((await state(first.sessionId!)).user).toBeNull();
  const abort = new AbortController();
  const stream = await GET(new Request("http://127.0.0.1:3000/api/events", {
    headers: { cookie: `mb_demo_session=${a.token}` }, signal: abort.signal,
  }));
  const reader = stream.body!.getReader();
  let text = "";
  try {
    while (!text.includes("event: state")) text += new TextDecoder().decode((await reader.read()).value);
    const event = JSON.parse(/event: state\ndata: (.*)\n\n/.exec(text)![1]);
    expect(event.sessionId).toBe(first.sessionId);
  } finally { abort.abort(); await reader.cancel(); }
});

test("login response exposes its new session reference and logout response clears it", async () => {
  const email = "http-login@example.test";
  ledger.requestCode(email);
  const response = await POST(request("/api/auth/login", "", { email, code: "123456" }));
  const token = /mb_demo_session=([a-f0-9]{64})/.exec(response.headers.get("set-cookie")!)![1];
  const loggedIn: BridgeState = await response.json();
  expect(loggedIn.sessionId).toMatch(/^[a-f0-9]{64}$/);
  expect((await state(token)).sessionId).toBe(loggedIn.sessionId);
  const loggedOut = await POST(request("/api/auth/logout", token, {}));
  expect((await loggedOut.json()).sessionId).toBeNull();
});

test("missing, malformed or another session reference is rejected before contacting Privy", async () => {
  const a = login();
  const b = login();
  for (const expected of [undefined, null, 1, "invalid", "0".repeat(64), (await state(b.token)).sessionId]) {
    const response = await link(a.token, expected);
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("SESSION_CHANGED");
  }
  expect(resolveLinked).not.toHaveBeenCalled();
  expect(ledger.state(a.accountId).wallet.active).toBe(false);
});

test("valid current session links once and returns a snapshot bound to that same session", async () => {
  const a = login();
  const expected = (await state(a.token)).sessionId;
  const response = await link(a.token, expected);
  expect(response.status).toBe(200);
  const linked: BridgeState = await response.json();
  expect(linked.sessionId).toBe(expected);
  expect(linked.wallet.address).toBe(SMART);
  expect(resolveLinked).toHaveBeenCalledTimes(1);
});

for (const sameAccount of [false, true]) {
  test(`logout during Privy resolution cannot persist a link after ${sameAccount ? "same-account" : "other-account"} login`, async () => {
    const a = login();
    const expected = (await state(a.token)).sessionId;
    const pending = Promise.withResolvers<{ smartAccount: string; ownerAddress: string }>();
    resolveLinked.mockReturnValue(pending.promise);
    const responsePromise = link(a.token, expected);
    await vi.waitFor(() => expect(resolveLinked).toHaveBeenCalledTimes(1));
    ledger.logout(a.token);
    const b = login(sameAccount ? "link-session@example.test" : "other@example.test");
    pending.resolve({ smartAccount: SMART, ownerAddress: OWNER });
    const response = await responsePromise;
    expect(response.status).toBe(401);
    expect(ledger.state(a.accountId).wallet.active).toBe(false);
    expect(ledger.state(b.accountId).wallet.active).toBe(false);
  });
}

test("repointing the captured session during resolution cannot link the original or new account", async () => {
  const a = login();
  const b = login("other@example.test");
  const expected = (await state(a.token)).sessionId;
  const pending = Promise.withResolvers<{ smartAccount: string; ownerAddress: string }>();
  resolveLinked.mockReturnValue(pending.promise);
  const responsePromise = link(a.token, expected);
  await vi.waitFor(() => expect(resolveLinked).toHaveBeenCalledTimes(1));
  ledger.db.prepare("UPDATE sessions SET account_id=? WHERE token_hash=?").run(b.accountId, createHash("sha256").update(a.token).digest("hex"));
  pending.resolve({ smartAccount: SMART, ownerAddress: OWNER });
  expect((await responsePromise).status).toBe(401);
  expect(ledger.state(a.accountId).wallet.active).toBe(false);
  expect(ledger.state(b.accountId).wallet.active).toBe(false);
});

for (const sameAccount of [false, true]) {
  test(`cookie replaced before dispatch rejects the retained reference for ${sameAccount ? "the same" : "another"} account`, async () => {
    const a = login();
    const expected = (await state(a.token)).sessionId;
    const b = login(sameAccount ? "link-session@example.test" : "other@example.test");
    expect((await link(b.token, expected)).status).toBe(409);
    expect(resolveLinked).not.toHaveBeenCalled();
    expect(ledger.state(a.accountId).wallet.active).toBe(false);
    expect(ledger.state(b.accountId).wallet.active).toBe(false);
  });
}

test("session expiry during resolution rejects the link before writing", async () => {
  const a = login();
  const expected = (await state(a.token)).sessionId;
  const pending = Promise.withResolvers<{ smartAccount: string; ownerAddress: string }>();
  resolveLinked.mockReturnValue(pending.promise);
  const responsePromise = link(a.token, expected);
  await vi.waitFor(() => expect(resolveLinked).toHaveBeenCalledTimes(1));
  ledger.db.prepare("UPDATE sessions SET expires_at=0 WHERE token_hash=?").run(createHash("sha256").update(a.token).digest("hex"));
  pending.resolve({ smartAccount: SMART, ownerAddress: OWNER });
  expect((await responsePromise).status).toBe(401);
  expect(ledger.state(a.accountId).wallet.active).toBe(false);
});

test("the public reference cannot replace cookie authentication for a link", async () => {
  const a = login();
  const reference = (await state(a.token)).sessionId!;
  expect((await link(reference, reference)).status).toBe(401);
  expect((await link("", reference)).status).toBe(401);
  expect(resolveLinked).not.toHaveBeenCalled();
});

test("a completed action still notifies live sessions when the caller was revoked before its response", async () => {
  const a = login();
  const pending = Promise.withResolvers<BridgeState>();
  vi.spyOn(ledger, "advance").mockReturnValue(pending.promise);
  const notify = vi.spyOn(ledger, "notifyChange");
  const responsePromise = POST(request("/api/reconciliation/advance", a.token, {}));
  await vi.waitFor(() => expect(ledger.advance).toHaveBeenCalledTimes(1));
  ledger.setNetwork(a.accountId, 1);
  ledger.logout(a.token);
  pending.resolve(ledger.state(a.accountId));
  expect((await responsePromise).status).toBe(401);
  expect(notify).toHaveBeenCalledWith(a.accountId);
});
