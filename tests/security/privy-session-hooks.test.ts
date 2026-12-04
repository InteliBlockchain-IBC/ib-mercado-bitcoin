// @vitest-environment happy-dom
import assert from "node:assert/strict";
import { act, createElement, StrictMode, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, test, vi } from "vitest";
import { usePrivyFlow } from "../../src/hooks/use-privy-flow.ts";
import type { PrivyFlow } from "../../src/hooks/use-privy-flow.ts";
import { SignerError } from "../../src/components/privy/signer.ts";
import { PENDING_HASHES_KEY } from "../../src/lib/client/pending-hashes.ts";
import type { PrivySigner, SmartAccountStatus, SmartAccountTarget, SignatureRequest as SignerSignatureRequest } from "../../src/components/privy/signer.ts";
import type { BridgeState, SignatureRequest as DomainSignatureRequest, Transaction } from "../../src/lib/domain/contracts.ts";
import type { Perform } from "../../src/hooks/use-bridge-state.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OWNER_A = `0x${"a1".repeat(20)}`;
const OWNER_B = `0x${"b2".repeat(20)}`;
const SMART_ACCOUNT = `0x${"c3".repeat(20)}`;
const TOKEN = "0x" as const;
const HASH = `0x${"d4".repeat(32)}`;
const ZERO_ADDRESS = `0x${"00".repeat(20)}`;

type TestState = BridgeState;
type GuardSource = { getSessionGuard: () => () => boolean; invalidate: () => void };
type PerformCall = { key: string; url: string; body: unknown };

interface MountOptions {
  state: TestState | null;
  privyMode: boolean;
  getSessionGuard: () => () => boolean;
  respond?: (call: PerformCall) => Promise<TestState | null>;
  strict?: boolean;
}

interface Mounted {
  readonly flow: PrivyFlow;
  readonly busy: string | null;
  readonly error: string;
  readonly notice: string;
  readonly calls: PerformCall[];
  setSigner(next: PrivySigner | null): Promise<void>;
  setBusy(next: string | null): Promise<void>;
  update(next: Partial<MountOptions>): Promise<void>;
  unmount(): Promise<void>;
}

const status: SmartAccountStatus = {
  address: SMART_ACCOUNT,
  balanceWei: 1_000_000_000_000_000n,
  balanceEth: "0.001",
  deployed: true,
};

function makeState(overrides: Partial<TestState> = {}): TestState {
  return {
    mode: "privy",
    privyAppId: "app-id",
    sessionId: "session-a",
    snapshot: { accountId: "account-a", revision: "1" },
    network: { name: "Sepolia", chainId: 11155111, connectedChainId: 11155111 },
    user: { email: "same@example.com" },
    wallet: {
      active: true,
      address: SMART_ACCOUNT,
      ownerAddress: OWNER_A,
      simulated: false,
      smartAccount: { type: "coinbase", entryPoint: "0.6" },
    },
    balances: {
      custodialAvailable: "0",
      custodialReserved: "0",
      walletAvailable: "0",
      walletReserved: "0",
      walletRemainderMicros: "0",
      custodialRemainderMicros: "0",
      total: "0",
    },
    transactions: [],
    reconciliation: { balanced: true, initialMicros: "0", currentMicros: "0", differenceMicros: "0" },
    ...overrides,
  };
}

function signerFixture(options: Partial<{
  ready: boolean;
  token: () => Promise<string | null>;
  authenticated: boolean;
  ownerAddress: string | null;
  status: (address: string) => Promise<SmartAccountStatus>;
  send: (transferId: string, request: SignerSignatureRequest, target: SmartAccountTarget) => Promise<string>;
  login: () => void;
}> = {}): PrivySigner {
  return {
    ready: options.ready ?? true,
    authenticated: options.authenticated ?? true,
    ownerAddress: options.ownerAddress === undefined ? OWNER_A : options.ownerAddress,
    login: options.login ?? vi.fn(),
    logout: vi.fn(async () => undefined),
    getAccessToken: vi.fn(options.token ?? (async () => TOKEN)),
    getSmartAccountStatus: vi.fn(options.status ?? (async () => status)),
    sendUserOperation: vi.fn(options.send ?? (async () => HASH)),
  } as PrivySigner;
}

function guardSource(): GuardSource {
  let generation = 0;
  return {
    getSessionGuard: () => {
      const captured = generation;
      return () => captured === generation;
    },
    invalidate: () => { generation += 1; },
  };
}

async function flushMicrotasks(times = 10) {
  await act(async () => {
    for (let index = 0; index < times; index += 1) await Promise.resolve();
  });
}

async function mount(options: MountOptions): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const calls: PerformCall[] = [];
  let currentOptions = options;
  let snapshot = { busy: null as string | null, error: "", notice: "" };
  let flow: PrivyFlow | null = null;
  let setters: {
    setBusy: Dispatch<SetStateAction<string | null>>;
    setError: Dispatch<SetStateAction<string>>;
    setNotice: Dispatch<SetStateAction<string>>;
  } | null = null;

  function Probe({ incoming }: { incoming: MountOptions }) {
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const perform: Perform = async (key, url, body) => {
      const call: PerformCall = { key, url, body };
      calls.push(call);
      const guard = incoming.getSessionGuard();
      setBusy(key);
      setError("");
      setNotice("");
      try {
        return incoming.respond ? await incoming.respond(call) : null;
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Não foi possível concluir a ação.");
        return null;
      } finally {
        if (guard()) setBusy(null);
      }
    };
    setters = { setBusy, setError, setNotice };
    flow = usePrivyFlow({
      state: incoming.state,
      privyMode: incoming.privyMode,
      perform,
      getSessionGuard: incoming.getSessionGuard,
      setBusy,
      setError,
      setNotice,
    });
    snapshot = { busy, error, notice };
    return null;
  }

  const render = (incoming: MountOptions) => {
    const probe = createElement(Probe, { incoming });
    root.render(incoming.strict ? createElement(StrictMode, null, probe) : probe);
  };

  await act(async () => { render(currentOptions); });

  return {
    get flow() {
      assert.ok(flow, "hook ainda não montado");
      return flow;
    },
    get busy() { return snapshot.busy; },
    get error() { return snapshot.error; },
    get notice() { return snapshot.notice; },
    calls,
    async setSigner(next) {
      await act(async () => { flow!.setSigner(next); });
    },
    async setBusy(next) {
      await act(async () => { setters!.setBusy(next); });
    },
    async update(next) {
      currentOptions = { ...currentOptions, ...next };
      await act(async () => { render(currentOptions); });
    },
    async unmount() {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

function linkCalls(calls: PerformCall[]) {
  return calls.filter((call) => call.url === "/api/wallet/link");
}

async function mountSigning(
  signer: PrivySigner,
  options: {
    state?: TestState;
    respond?: (call: PerformCall) => Promise<TestState | null>;
    getSessionGuard?: () => () => boolean;
  } = {},
) {
  const guards = guardSource();
  const mounted = await mount({
    state: options.state ?? makeState({ transactions: [transactionFixture()] }),
    privyMode: true,
    getSessionGuard: options.getSessionGuard ?? guards.getSessionGuard,
    respond: options.respond ?? (async () => null),
  });
  await mounted.setSigner(signer);
  await flushMicrotasks();
  return { mounted, guards };
}

function signatureRequestFixture(overrides: Partial<DomainSignatureRequest> = {}): DomainSignatureRequest {
  return {
    chainId: 11155111,
    token: ZERO_ADDRESS,
    to: OWNER_B,
    amountUnits: "1000000",
    smartAccount: SMART_ACCOUNT,
    ownerAddress: OWNER_A,
    entryPoint: "0.6",
    ...overrides,
  };
}

function transactionFixture(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: "tx-1",
    direction: "wallet_to_mb",
    amount: "1.00",
    amountMicros: "1000000",
    status: "awaiting_user_signature",
    broadcastState: null,
    simulationOutcome: "confirmed",
    simulationId: "sim-1",
    hash: null,
    txHash: null,
    explorerUrl: null,
    userOpHash: null,
    fromAddress: SMART_ACCOUNT,
    toAddress: ZERO_ADDRESS,
    amountUnits: "1000000",
    signatureRequest: signatureRequestFixture(),
    failureReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    settlesAt: "2026-01-01T00:00:00.000Z",
    submittedAt: null,
    settledAt: null,
    idempotencyKey: "idem-1",
    ...overrides,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  window.localStorage.clear();
});

test("caminho normal envia token e sessionId capturado, uma única vez, com busy durante o token", async () => {
  const token = Promise.withResolvers<string | null>();
  const getAccessToken = vi.fn(() => token.promise);
  const signer = signerFixture({ token: getAccessToken });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard, respond: async () => makeState() });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });

  assert.equal(mounted.busy, "link");
  assert.equal(getAccessToken.mock.calls.length, 1);
  assert.equal(mounted.calls.length, 0);

  await act(async () => { mounted.flow.connectWallet(); });
  assert.equal(getAccessToken.mock.calls.length, 1, "clique repetido não busca outro token");
  assert.equal(mounted.calls.length, 0);

  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.deepEqual(linkCalls(mounted.calls)[0], {
    key: "link",
    url: "/api/wallet/link",
    body: { privyAccessToken: "privy-token-a", expectedSessionId: "session-a" },
  });
  assert.equal(mounted.busy, null);
  assert.match(mounted.notice, /Smart account vinculada/);
  assert.equal(mounted.error, "");
});

test("StrictMode preserva o guard de montagem e vincula normalmente", async () => {
  const signer = signerFixture({ token: async () => "privy-token-strict" });
  const mounted = await mount({
    state: makeState(),
    privyMode: true,
    getSessionGuard: guardSource().getSessionGuard,
    respond: async () => makeState(),
    strict: true,
  });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.deepEqual(linkCalls(mounted.calls)[0].body, {
    privyAccessToken: "privy-token-strict",
    expectedSessionId: "session-a",
  });
  assert.match(mounted.notice, /Smart account vinculada/);
});

test("sem sessionId não busca token nem envia POST", async () => {
  const token = vi.fn(async () => "privy-token-a");
  const signer = signerFixture({ token });
  const mounted = await mount({ state: makeState({ sessionId: null }), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();

  assert.equal(token.mock.calls.length, 0);
  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.notice, "");
});

test("token obtido em A não é enviado após logout", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  assert.equal(mounted.busy, "link");

  guards.invalidate();
  await mounted.update({
    state: makeState({
      sessionId: null,
      user: null,
      wallet: { active: false, address: null, ownerAddress: null, simulated: false, smartAccount: null },
    }),
  });
  assert.equal(mounted.busy, null);

  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.error, "");
  assert.equal(mounted.notice, "");
  assert.equal(mounted.busy, null);
});

test("token obtido em A não é enviado para nova sessão do mesmo email", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });

  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.error, "");
  assert.equal(mounted.notice, "");
});

test("token obtido em A não é enviado após reset da mesma conta", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });

  guards.invalidate();
  await mounted.update({ state: makeState() });

  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.notice, "");
});

test("reset sem mudança de state/props libera o busy e não envia o token antigo", async () => {
  const token = Promise.withResolvers<string | null>();
  const getAccessToken = vi.fn(() => token.promise);
  const signer = signerFixture({ token: getAccessToken });
  const guards = guardSource();
  const initialState = makeState();
  const mounted = await mount({ state: initialState, privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  assert.equal(mounted.busy, "link");

  guards.invalidate();
  await mounted.update({});
  assert.equal(mounted.busy, null);

  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.notice, "");
  assert.equal(mounted.error, "");
});

test("token obtido em A não é enviado após unmount", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await mounted.unmount();

  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 0);
});

test("troca de signer com token diferido não envia vínculo do signer antigo", async () => {
  const tokenA = Promise.withResolvers<string | null>();
  const signerA = signerFixture({ token: () => tokenA.promise, ownerAddress: OWNER_A });
  const tokenB = vi.fn(async () => "privy-token-b");
  const signerB = signerFixture({ token: tokenB, ownerAddress: OWNER_A });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signerA);

  await act(async () => { mounted.flow.connectWallet(); });
  await mounted.setSigner(signerB);

  tokenA.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.notice, "");
  assert.equal(mounted.error, "");
  assert.equal(mounted.busy, null);
});

test("login automático iniciado em A não vincula quando a mesma conta reloga em B antes de autenticar", async () => {
  const tokenA = vi.fn(async () => "privy-token-a");
  const login = vi.fn();
  const signerA = signerFixture({ authenticated: false, ownerAddress: null, token: tokenA, login });
  const tokenB = vi.fn(async () => "privy-token-b");
  const signerB = signerFixture({ authenticated: true, ownerAddress: OWNER_A, token: tokenB });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signerA);

  await act(async () => { mounted.flow.connectWallet(); });
  assert.equal(login.mock.calls.length, 1);

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });
  await mounted.setSigner(signerB);
  await flushMicrotasks();

  assert.equal(tokenA.mock.calls.length, 0);
  assert.equal(tokenB.mock.calls.length, 0);
  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.notice, "");
  assert.equal(mounted.error, "");
});

test("login automático na mesma sessão vincula com o guard capturado no connect", async () => {
  const token = Promise.withResolvers<string | null>();
  const signerA = signerFixture({ authenticated: false, ownerAddress: null });
  const signerB = signerFixture({ authenticated: true, ownerAddress: OWNER_A, token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard, respond: async () => makeState() });
  await mounted.setSigner(signerA);

  await act(async () => { mounted.flow.connectWallet(); });
  await mounted.setSigner(signerB);
  await flushMicrotasks();

  assert.equal(mounted.busy, "link");
  token.resolve("privy-token-auto");
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.deepEqual(linkCalls(mounted.calls)[0].body, {
    privyAccessToken: "privy-token-auto",
    expectedSessionId: "session-a",
  });
  assert.match(mounted.notice, /Smart account vinculada/);
});

test("erro de token da sessão atual aparece", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  token.reject(new Error("privy indisponível"));
  await flushMicrotasks();

  assert.equal(mounted.error, "Não foi possível obter a sessão Privy. Conecte a wallet novamente.");
  assert.equal(mounted.notice, "");
  assert.equal(mounted.busy, null);
  assert.equal(linkCalls(mounted.calls).length, 0);
});

test("erro de token da sessão atual libera nova tentativa", async () => {
  const firstToken = Promise.withResolvers<string | null>();
  const getAccessToken = vi.fn()
    .mockImplementationOnce(() => firstToken.promise)
    .mockResolvedValueOnce("privy-token-retry");
  const signer = signerFixture({ token: getAccessToken });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard, respond: async () => makeState() });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  firstToken.reject(new Error("privy indisponível"));
  await flushMicrotasks();
  assert.equal(mounted.error, "Não foi possível obter a sessão Privy. Conecte a wallet novamente.");

  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();

  assert.equal(getAccessToken.mock.calls.length, 2);
  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.deepEqual(linkCalls(mounted.calls)[0].body, {
    privyAccessToken: "privy-token-retry",
    expectedSessionId: "session-a",
  });
  assert.match(mounted.notice, /Smart account vinculada/);
  assert.equal(mounted.error, "");
});

test("erro de token da sessão anterior não aparece", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });

  token.reject(new Error("privy indisponível"));
  await flushMicrotasks();

  assert.equal(mounted.error, "");
  assert.equal(linkCalls(mounted.calls).length, 0);
});

test("sucesso antigo não gera notice na sessão nova", async () => {
  const token = Promise.withResolvers<string | null>();
  const performResult = Promise.withResolvers<TestState | null>();
  const signer = signerFixture({ token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({
    state: makeState(),
    privyMode: true,
    getSessionGuard: guards.getSessionGuard,
    respond: () => performResult.promise,
  });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  token.resolve("privy-token-a");
  await flushMicrotasks();
  assert.equal(linkCalls(mounted.calls).length, 1);

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });
  performResult.resolve(makeState({ sessionId: "session-b" }));
  await flushMicrotasks();

  assert.equal(mounted.notice, "");
  assert.equal(mounted.error, "");
});

test("perform antigo não deixa o busy da vinculação preso", async () => {
  const performResult = Promise.withResolvers<TestState | null>();
  const signer = signerFixture({ token: async () => "privy-token-a" });
  const guards = guardSource();
  const mounted = await mount({
    state: makeState(),
    privyMode: true,
    getSessionGuard: guards.getSessionGuard,
    respond: () => performResult.promise,
  });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();
  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.equal(mounted.busy, "link");

  guards.invalidate();
  performResult.resolve(makeState());
  await flushMicrotasks();

  assert.equal(mounted.busy, null);
  assert.equal(mounted.notice, "");
  assert.equal(mounted.error, "");
});

test("descartar token antigo preserva o busy de outra ação", async () => {
  const token = Promise.withResolvers<string | null>();
  const signer = signerFixture({ token: () => token.promise });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await mounted.setBusy("sign-7");

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });
  token.resolve("privy-token-a");
  await flushMicrotasks();

  assert.equal(mounted.busy, "sign-7");
  assert.equal(linkCalls(mounted.calls).length, 0);
});

test("relogin da mesma conta recarrega o status da smart account", async () => {
  const getSmartAccountStatus = vi.fn(async () => status);
  const signer = signerFixture({ status: getSmartAccountStatus });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);
  await flushMicrotasks();

  assert.equal(getSmartAccountStatus.mock.calls.length, 1);
  assert.deepEqual(mounted.flow.aaStatus, status);

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });
  await flushMicrotasks();

  assert.equal(getSmartAccountStatus.mock.calls.length, 2);
  assert.deepEqual(mounted.flow.aaStatus, status);
});

test("rerender normal com o mesmo signer não aborta o vínculo em andamento", async () => {
  const token = Promise.withResolvers<string | null>();
  const getAccessToken = vi.fn(() => token.promise);
  const signer = signerFixture({ token: getAccessToken });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard, respond: async () => makeState() });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await mounted.update({ state: makeState() });
  token.resolve("privy-token-rerender");
  await flushMicrotasks();

  assert.equal(getAccessToken.mock.calls.length, 1);
  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.deepEqual(linkCalls(mounted.calls)[0].body, {
    privyAccessToken: "privy-token-rerender",
    expectedSessionId: "session-a",
  });
  assert.match(mounted.notice, /Smart account vinculada/);
});

test("status de smart account de A não sobrescreve após troca de sessão", async () => {
  const firstStatus = Promise.withResolvers<SmartAccountStatus>();
  const secondStatus = Promise.withResolvers<SmartAccountStatus>();
  const getSmartAccountStatus = vi.fn()
    .mockImplementationOnce(() => firstStatus.promise)
    .mockImplementationOnce(() => secondStatus.promise);
  const signer = signerFixture({ status: getSmartAccountStatus });
  const guards = guardSource();
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);
  await flushMicrotasks();
  assert.equal(getSmartAccountStatus.mock.calls.length, 1);
  assert.equal(mounted.flow.aaStatus, null);

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b" }) });
  await flushMicrotasks();
  assert.equal(getSmartAccountStatus.mock.calls.length, 2);

  firstStatus.resolve({ ...status, balanceEth: "9" });
  await flushMicrotasks();
  assert.equal(mounted.flow.aaStatus, null);

  secondStatus.resolve(status);
  await flushMicrotasks();
  assert.deepEqual(mounted.flow.aaStatus, status);
});

test("UserOperation de A não é registrada após troca de sessão", async () => {
  const send = Promise.withResolvers<string>();
  const sendUserOperation = vi.fn(() => send.promise);
  const signer = signerFixture({ send: sendUserOperation });
  const guards = guardSource();
  const mounted = await mount({ state: makeState({ transactions: [transactionFixture()] }), privyMode: true, getSessionGuard: guards.getSessionGuard });
  await mounted.setSigner(signer);
  await flushMicrotasks();

  await act(async () => { void mounted.flow.signTransaction(transactionFixture()); });
  assert.equal(mounted.busy, "sign-tx-1");
  assert.equal(sendUserOperation.mock.calls.length, 1);

  guards.invalidate();
  await mounted.update({ state: makeState({ sessionId: "session-b", transactions: [transactionFixture()] }) });
  send.resolve(HASH);
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 0);
  assert.equal(mounted.error, "");
  assert.equal(mounted.notice, "");
  assert.equal(mounted.busy, null);
});

test("UserOperation atual continua e registra o envio", async () => {
  const signer = signerFixture({ send: async () => HASH });
  const guards = guardSource();
  const mounted = await mount({
    state: makeState({ transactions: [transactionFixture()] }),
    privyMode: true,
    getSessionGuard: guards.getSessionGuard,
    respond: async () => makeState({ transactions: [transactionFixture()] }),
  });
  await mounted.setSigner(signer);
  await flushMicrotasks();

  await act(async () => { void mounted.flow.signTransaction(transactionFixture()); });
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 1);
  assert.equal(mounted.calls[0].url, "/api/reconciliation/advance");
  assert.match(mounted.notice, /UserOperation registrada/);
  assert.equal(mounted.busy, null);
  assert.equal(mounted.error, "");
});

test("signTransaction recusa pedido sem signatureRequest", async () => {
  const sendUserOperation = vi.fn(async () => HASH);
  const tx = transactionFixture({ signatureRequest: null });
  const { mounted } = await mountSigning(signerFixture({ send: sendUserOperation }), { state: makeState({ transactions: [tx] }) });

  await act(async () => { await mounted.flow.signTransaction(tx); });

  assert.equal(mounted.error, "O servidor ainda não enviou os dados para assinatura. Aguarde a próxima atualização.");
  assert.equal(sendUserOperation.mock.calls.length, 0);
  assert.equal(mounted.busy, null);
});

test("signTransaction recusa signer não autenticado", async () => {
  const sendUserOperation = vi.fn(async () => HASH);
  const signer = signerFixture({ authenticated: false, ownerAddress: null, send: sendUserOperation });
  const { mounted } = await mountSigning(signer);

  await act(async () => { await mounted.flow.signTransaction(transactionFixture()); });

  assert.equal(mounted.error, "Conecte sua wallet Privy antes de assinar.");
  assert.equal(sendUserOperation.mock.calls.length, 0);
  assert.equal(mounted.busy, null);
});

test("signTransaction recusa owner diferente da conta vinculada", async () => {
  const sendUserOperation = vi.fn(async () => HASH);
  const signer = signerFixture({ ownerAddress: OWNER_B, send: sendUserOperation });
  const { mounted } = await mountSigning(signer);
  assert.equal(mounted.flow.walletMismatch, true);
  assert.equal(mounted.flow.signerReady, false);

  await act(async () => { await mounted.flow.signTransaction(transactionFixture()); });

  assert.equal(mounted.error, "A wallet Privy conectada não é a assinante vinculada a esta conta. Entre com a mesma conta Privy.");
  assert.equal(sendUserOperation.mock.calls.length, 0);
  assert.equal(mounted.busy, null);
});

test("signTransaction recusa smart account divergente do servidor", async () => {
  const sendUserOperation = vi.fn(async () => HASH);
  const tx = transactionFixture({ signatureRequest: signatureRequestFixture({ smartAccount: OWNER_B }) });
  const { mounted } = await mountSigning(signerFixture({ send: sendUserOperation }), { state: makeState({ transactions: [tx] }) });

  await act(async () => { await mounted.flow.signTransaction(tx); });

  assert.equal(mounted.error, "Smart account divergente do servidor. Atualize a página.");
  assert.equal(sendUserOperation.mock.calls.length, 0);
  assert.equal(mounted.busy, null);
});

test("signTransaction mostra erro no_eth e reconsulta o status da smart account", async () => {
  const getSmartAccountStatus = vi.fn(async () => status);
  const signer = signerFixture({
    status: getSmartAccountStatus,
    send: async () => { throw new SignerError("no_eth"); },
  });
  const { mounted } = await mountSigning(signer);
  assert.equal(getSmartAccountStatus.mock.calls.length, 1);

  await act(async () => { await mounted.flow.signTransaction(transactionFixture()); });
  await flushMicrotasks();

  assert.match(mounted.error, /precisa de ETH Sepolia/);
  assert.equal(getSmartAccountStatus.mock.calls.length, 2);
  assert.equal(mounted.calls.length, 0);
  assert.equal(mounted.busy, null);
});

test("signTransaction mostra erro genérico do signer sem reconsultar o status", async () => {
  const getSmartAccountStatus = vi.fn(async () => status);
  const signer = signerFixture({
    status: getSmartAccountStatus,
    send: async () => { throw new Error("signer explodiu"); },
  });
  const { mounted } = await mountSigning(signer);
  assert.equal(getSmartAccountStatus.mock.calls.length, 1);

  await act(async () => { await mounted.flow.signTransaction(transactionFixture()); });
  await flushMicrotasks();

  assert.equal(mounted.error, "Não foi possível confirmar o registro da UserOperation. Consulte a atividade antes de tentar de novo.");
  assert.equal(getSmartAccountStatus.mock.calls.length, 1);
  assert.equal(mounted.busy, null);
});

test("signTransaction delayed libera busy e registra no signer atual", async () => {
  const send = Promise.withResolvers<string>();
  const sendUserOperation = vi.fn(() => send.promise);
  const { mounted } = await mountSigning(signerFixture({ send: sendUserOperation }), {
    respond: async () => makeState({ transactions: [transactionFixture()] }),
  });

  await act(async () => { void mounted.flow.signTransaction(transactionFixture()); });
  assert.equal(mounted.busy, "sign-tx-1");
  assert.equal(sendUserOperation.mock.calls.length, 1);

  send.resolve(HASH);
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 1);
  assert.equal(mounted.calls[0].url, "/api/reconciliation/advance");
  assert.match(mounted.notice, /UserOperation registrada/);
  assert.equal(mounted.busy, null);
});

test("erro delayed de A não aparece após troca de signer", async () => {
  const send = Promise.withResolvers<string>();
  const signerA = signerFixture({ send: () => send.promise });
  const signerB = signerFixture({ ownerAddress: OWNER_A });
  const { mounted } = await mountSigning(signerA);

  await act(async () => { void mounted.flow.signTransaction(transactionFixture()); });
  assert.equal(mounted.busy, "sign-tx-1");

  await mounted.setSigner(signerB);
  send.reject(new SignerError("rejected"));
  await flushMicrotasks();

  assert.equal(mounted.error, "");
  assert.equal(mounted.calls.length, 0);
  assert.equal(mounted.busy, null);
});

test("sucesso delayed de A não é registrado após troca de signer", async () => {
  const send = Promise.withResolvers<string>();
  const signerA = signerFixture({ send: () => send.promise });
  const signerB = signerFixture({ ownerAddress: OWNER_A });
  const { mounted } = await mountSigning(signerA);

  await act(async () => { void mounted.flow.signTransaction(transactionFixture()); });
  await mounted.setSigner(signerB);
  send.resolve(HASH);
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 0);
  assert.equal(mounted.notice, "");
  assert.equal(mounted.error, "");
  assert.equal(mounted.busy, null);
});

test("hash legado registra submissão sem assinar nova UserOperation", async () => {
  const tx = transactionFixture({ id: "tx-legacy" });
  window.localStorage.setItem(PENDING_HASHES_KEY, JSON.stringify({ [tx.id]: HASH }));
  const sendUserOperation = vi.fn(async () => HASH);
  const { mounted } = await mountSigning(signerFixture({ send: sendUserOperation }), {
    state: makeState({ transactions: [tx] }),
    respond: async () => makeState({ transactions: [tx] }),
  });
  assert.deepEqual(mounted.flow.pendingHashes, { [tx.id]: HASH });

  await act(async () => { await mounted.flow.signTransaction(tx); });
  await flushMicrotasks();

  assert.equal(sendUserOperation.mock.calls.length, 0);
  assert.equal(mounted.calls.length, 1);
  assert.equal(mounted.calls[0].url, "/api/transfers/tx-legacy/submission");
  assert.deepEqual(mounted.calls[0].body, { userOpHash: HASH });
  assert.match(mounted.notice, /UserOperation registrada/);
  assert.equal(mounted.busy, null);
});

test("hash legado não é registrado quando o guard já está inválido", async () => {
  const tx = transactionFixture({ id: "tx-legacy" });
  window.localStorage.setItem(PENDING_HASHES_KEY, JSON.stringify({ [tx.id]: HASH }));
  const { mounted } = await mountSigning(signerFixture(), {
    state: makeState({ transactions: [tx] }),
    getSessionGuard: () => () => false,
  });

  await act(async () => { await mounted.flow.signTransaction(tx); });
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 0);
  assert.equal(mounted.busy, null);
  assert.equal(mounted.error, "");
});

test("perform sem next no caminho atual anexa aviso de operação já registrada", async () => {
  const { mounted } = await mountSigning(signerFixture({ send: async () => HASH }), {
    respond: async () => null,
  });

  await act(async () => { await mounted.flow.signTransaction(transactionFixture()); });
  await flushMicrotasks();

  assert.equal(mounted.calls.length, 1);
  assert.match(mounted.error, /A UserOperation já foi registrada/);
  assert.equal(mounted.busy, null);
});

test("falha de status da smart account mantém o aviso indisponível", async () => {
  const getSmartAccountStatus = vi.fn(async () => { throw new Error("rpc indisponível"); });
  const signer = signerFixture({ status: getSmartAccountStatus });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });

  await mounted.setSigner(signer);
  await flushMicrotasks();

  assert.equal(getSmartAccountStatus.mock.calls.length, 1);
  assert.equal(mounted.flow.aaStatus, null);
});

test("connect autenticado sem embedded wallet aguarda o owner e vincula na mesma sessão", async () => {
  const getAccessToken = vi.fn(async () => "privy-token-wait");
  const signerWithoutOwner = signerFixture({ authenticated: true, ownerAddress: null, token: getAccessToken });
  const signerWithOwner = signerFixture({ authenticated: true, ownerAddress: OWNER_A, token: getAccessToken });
  const mounted = await mount({
    state: makeState(),
    privyMode: true,
    getSessionGuard: guardSource().getSessionGuard,
    respond: async () => makeState(),
  });
  await mounted.setSigner(signerWithoutOwner);

  await act(async () => { mounted.flow.connectWallet(); });
  assert.match(mounted.notice, /Preparando sua embedded wallet/);
  assert.equal(getAccessToken.mock.calls.length, 0);
  assert.equal(linkCalls(mounted.calls).length, 0);

  await mounted.setSigner(signerWithOwner);
  await flushMicrotasks();

  assert.equal(getAccessToken.mock.calls.length, 1);
  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.deepEqual(linkCalls(mounted.calls)[0].body, {
    privyAccessToken: "privy-token-wait",
    expectedSessionId: "session-a",
  });
  assert.match(mounted.notice, /Smart account vinculada/);
});

test("connect com signer ainda não pronto não busca token nem envia POST", async () => {
  const getAccessToken = vi.fn(async () => "privy-token");
  const signer = signerFixture({ ready: false, token: getAccessToken });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();

  assert.equal(mounted.flow.signerReady, false);
  assert.equal(getAccessToken.mock.calls.length, 0);
  assert.equal(linkCalls(mounted.calls).length, 0);
  assert.equal(mounted.notice, "");
});

test("hashes legados de transferência encerrada são removidos do storage", async () => {
  const tx = transactionFixture({ id: "tx-old" });
  window.localStorage.setItem(PENDING_HASHES_KEY, JSON.stringify({ [tx.id]: HASH }));
  const mounted = await mount({ state: makeState({ transactions: [tx] }), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await flushMicrotasks();
  assert.deepEqual(mounted.flow.pendingHashes, { [tx.id]: HASH });

  await mounted.update({ state: makeState({ transactions: [] }) });
  await flushMicrotasks();

  assert.deepEqual(mounted.flow.pendingHashes, {});
  assert.equal(window.localStorage.getItem(PENDING_HASHES_KEY), "{}");
});

test("refreshAaStatus reconsulta o status da smart account", async () => {
  const getSmartAccountStatus = vi.fn(async () => status);
  const signer = signerFixture({ status: getSmartAccountStatus });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signer);
  await flushMicrotasks();
  assert.equal(getSmartAccountStatus.mock.calls.length, 1);

  await act(async () => { mounted.flow.refreshAaStatus(); });
  await flushMicrotasks();

  assert.equal(getSmartAccountStatus.mock.calls.length, 2);
});

test("connect repetido durante login pendente não chama login de novo", async () => {
  const login = vi.fn();
  const signer = signerFixture({ authenticated: false, ownerAddress: null, login });
  const mounted = await mount({ state: makeState(), privyMode: true, getSessionGuard: guardSource().getSessionGuard });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();

  assert.equal(login.mock.calls.length, 1);
  assert.equal(linkCalls(mounted.calls).length, 0);
});

test("vínculo cujo perform não retorna estado não gera notice", async () => {
  const signer = signerFixture({ token: async () => "privy-token" });
  const mounted = await mount({
    state: makeState(),
    privyMode: true,
    getSessionGuard: guardSource().getSessionGuard,
    respond: async () => null,
  });
  await mounted.setSigner(signer);

  await act(async () => { mounted.flow.connectWallet(); });
  await flushMicrotasks();

  assert.equal(linkCalls(mounted.calls).length, 1);
  assert.equal(mounted.notice, "");
  assert.equal(mounted.busy, null);
});
