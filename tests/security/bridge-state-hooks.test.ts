// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeState, ProviderMode, Transaction, TransactionStatus } from "../../src/lib/domain/contracts";
import { OPEN_STATUSES } from "../../src/lib/client/bridge-view";
import { compareRevisions, decideSnapshotApplication } from "../../src/lib/client/bridge-state-order";
import { useBridgeState } from "../../src/hooks/use-bridge-state";
import { useLiveUpdates } from "../../src/hooks/use-live-updates";
import { mountHook, unmountMountedHooks } from "../helpers/mounted-hook";

const SESSION_A = "a".repeat(64);
const SESSION_B = "b".repeat(64);

type AccountState = BridgeState & {
  sessionId: string | null;
  snapshot: { accountId: string; revision: string } | null;
};

function transaction(id: string, status: TransactionStatus = "processing"): Transaction {
  return {
    id,
    direction: "mb_to_wallet",
    amount: "1.00",
    amountMicros: "1000000",
    status,
    broadcastState: null,
    simulationOutcome: "confirmed",
    simulationId: `simulation-${id}`,
    hash: null,
    txHash: null,
    explorerUrl: null,
    userOpHash: null,
    fromAddress: null,
    toAddress: null,
    amountUnits: null,
    signatureRequest: null,
    failureReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    settlesAt: "2026-01-01T00:00:01.000Z",
    submittedAt: null,
    settledAt: null,
    idempotencyKey: `key-${id}`,
  };
}

function makeState(options: {
  email?: string | null;
  sessionId?: string | null;
  accountId?: string;
  revision?: string;
  transactions?: Transaction[];
  mode?: ProviderMode;
} = {}): AccountState {
  const email = options.email === undefined ? "a@example.test" : options.email;
  const anonymous = email === null;
  const mode = options.mode ?? "simulated";
  return {
    mode,
    privyAppId: null,
    network: { name: "Sepolia", chainId: 11155111, connectedChainId: 11155111 },
    user: anonymous ? null : { email },
    wallet: { active: false, address: null, ownerAddress: null, simulated: mode === "simulated", smartAccount: null },
    balances: {
      custodialAvailable: "0.00",
      custodialReserved: "0.00",
      walletAvailable: "0.00",
      walletReserved: "0.00",
      walletRemainderMicros: "0",
      custodialRemainderMicros: "0",
      total: "0.00",
    },
    transactions: options.transactions ?? [],
    reconciliation: { balanced: true, initialMicros: "0", currentMicros: "0", differenceMicros: "0" },
    sessionId: anonymous ? null : options.sessionId === undefined ? SESSION_A : options.sessionId,
    snapshot: anonymous ? null : { accountId: options.accountId ?? "account-a", revision: options.revision ?? "1" },
  };
}

function anonymousState(): AccountState {
  return makeState({ email: null });
}

function revisionOf(state: BridgeState | null): string | null {
  return (state as AccountState | null)?.snapshot?.revision ?? null;
}

function sessionOf(state: BridgeState | null): string | null {
  return (state as AccountState | null)?.sessionId ?? null;
}

function transactionIds(state: BridgeState | null): string[] {
  return state?.transactions.map(({ id }) => id) ?? [];
}

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly signal: AbortSignal | null;
  aborted: boolean;
  settled: boolean;
  resolve(state: unknown): void;
  reject(error: Error): void;
}

class FetchMock {
  readonly calls: FetchCall[] = [];

  readonly fetch = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const call: FetchCall = {
      url,
      method: init.method ?? "GET",
      signal: init.signal ?? null,
      aborted: false,
      settled: false,
      resolve: (state) => {
        if (call.settled) return;
        call.settled = true;
        resolve(new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } }));
      },
      reject: (error) => {
        if (call.settled) return;
        call.settled = true;
        reject(error);
      },
    };
    init.signal?.addEventListener("abort", () => { call.aborted = true; });
    this.calls.push(call);
    return promise;
  });

  get stateCalls(): FetchCall[] {
    return this.calls.filter(({ url }) => url === "/api/state");
  }

  call(url: string, index = -1): FetchCall {
    const matches = this.calls.filter((call) => call.url === url);
    const call = matches.at(index);
    if (!call) throw new Error(`chamada ${url}[${index}] não encontrada`);
    return call;
  }
}

type StateListener = (event: MessageEvent<string>) => void;

class MockEventSource {
  static instances: MockEventSource[] = [];

  static install(): typeof MockEventSource {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    return MockEventSource;
  }

  readonly url: string;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly listeners = new Map<string, Set<StateListener>>();

  constructor(url: string | URL) {
    this.url = String(url);
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (!listener) return;
    const callback: StateListener = typeof listener === "function"
      ? listener as unknown as StateListener
      : (event) => listener.handleEvent(event);
    const listeners = this.listeners.get(type) ?? new Set<StateListener>();
    listeners.add(callback);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener as unknown as StateListener);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  error(): void {
    this.onerror?.(new Event("error"));
  }

  emitState(state: unknown): void {
    const event = { data: JSON.stringify(state) } as MessageEvent<string>;
    for (const listener of this.listeners.get("state") ?? []) listener(event);
  }
}

function installFetch(mock: FetchMock): FetchMock {
  vi.stubGlobal("fetch", mock.fetch);
  return mock;
}

function usePage() {
  const bridge = useBridgeState();
  useLiveUpdates({
    activeEmail: bridge.state?.user?.email,
    hasProcessing: bridge.state?.transactions.some((tx) => OPEN_STATUSES.has(tx.status)) ?? false,
    privyMode: bridge.state?.mode === "privy",
    sessionKey: bridge.sessionKey,
    setState: bridge.setState,
    setError: bridge.setError,
    getSessionGuard: bridge.getSessionGuard,
  });
  return bridge;
}

type Page = ReturnType<typeof mountHook<ReturnType<typeof usePage>>>;

async function resolveState(page: Page, call: FetchCall, state: BridgeState): Promise<void> {
  await page.act(async () => { call.resolve(state); });
  await page.flush();
}

async function fail(page: Page, call: FetchCall): Promise<void> {
  await page.act(async () => { call.reject(new Error("offline")); });
  await page.flush();
}

async function start(page: Page, action: () => Promise<unknown>): Promise<{ pending: Promise<unknown> }> {
  let pending!: Promise<unknown>;
  await page.act(() => { pending = action(); });
  return { pending };
}

afterEach(async () => {
  await unmountMountedHooks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ordenação de snapshots", () => {
  it("compara revisões decimais grandes sem perder precisão", () => {
    expect(compareRevisions("9007199254740993", "9007199254740992")).toBe(1);
    expect(compareRevisions("9007199254740992", "9007199254740993")).toBe(-1);
    expect(compareRevisions("10", "10")).toBe(0);
    expect(compareRevisions("10", "not-a-revision")).toBeNull();
  });

  it("não ordena snapshots de outra conta apenas pela revisão", () => {
    const current = makeState({ revision: "1", accountId: "account-a" });
    const other = makeState({ revision: "999", accountId: "account-b" });
    expect(decideSnapshotApplication(current, other, "stream")).toBe("reject-identity");
    expect(decideSnapshotApplication(current, other, "authoritative")).toBe("reject-invalid");
  });

  it("nunca aplica estado autenticado sem snapshot e revisão canônicos", () => {
    const missingSnapshot = makeState();
    missingSnapshot.snapshot = null;
    expect(decideSnapshotApplication(null, missingSnapshot, "authoritative")).toBe("reject-invalid");

    for (const revision of ["01", "not-a-revision", "9223372036854775808", ""]) {
      expect(decideSnapshotApplication(null, makeState({ revision }), "authoritative")).toBe("reject-invalid");
    }
    expect(decideSnapshotApplication(null, makeState({ accountId: "" }), "authoritative")).toBe("reject-invalid");
  });

  it("não aceita downgrade de campos ao trocar sessão", () => {
    const previous = makeState({ sessionId: "short-session-1", revision: "1" });
    const changed = makeState({ sessionId: "short-session-2", revision: "2" });
    expect(decideSnapshotApplication(previous, changed, "authoritative")).toBe("apply-session-change");

    changed.snapshot = null;
    expect(decideSnapshotApplication(previous, changed, "authoritative")).toBe("reject-invalid");
  });

  it("sessão nova na mesma conta preserva dados quando a resposta é mais antiga", () => {
    const previous = makeState({ sessionId: "short-session-1", revision: "9", accountId: "account-a" });
    const older = makeState({ sessionId: "short-session-2", revision: "8", accountId: "account-a" });
    expect(decideSnapshotApplication(previous, older, "authoritative")).toBe("adopt-session");
    const newer = makeState({ sessionId: "short-session-3", revision: "10", accountId: "account-a" });
    expect(decideSnapshotApplication(previous, newer, "authoritative")).toBe("apply-session-change");
  });

  it("anônimo exige sessionId e snapshot nulos", () => {
    const anonymous = anonymousState();
    expect(decideSnapshotApplication(null, anonymous, "authoritative")).toBe("apply");
    expect(decideSnapshotApplication(null, { ...anonymous, sessionId: "short" }, "authoritative")).toBe("reject-invalid");
    expect(decideSnapshotApplication(null, {
      ...anonymous,
      snapshot: { accountId: "account-a", revision: "1" },
    }, "authoritative")).toBe("reject-invalid");
  });

  it("revisão canônica respeita o limite do INTEGER do SQLite", () => {
    expect(compareRevisions("9223372036854775807", "9223372036854775806")).toBe(1);
    expect(compareRevisions("9223372036854775808", "1")).toBeNull();
    expect(compareRevisions("01", "1")).toBeNull();
  });

  it("recusa revisões wire não string sem coerção de Number, array ou objeto", () => {
    for (const value of [1, [1], Number.MAX_SAFE_INTEGER + 1, true, {}, null]) {
      const malformed = {
        ...makeState(),
        snapshot: { accountId: "account-a", revision: value },
      } as unknown as BridgeState;
      expect(decideSnapshotApplication(null, malformed, "authoritative")).toBe("reject-invalid");
      expect(compareRevisions("0", value as unknown as string)).toBeNull();
    }
  });
});

describe("ordem HTTP/SSE/polling", () => {
  it("GET autoritativo mais novo vence avanço de polling em voo e não ressuscita transações", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({
      mode: "privy",
      revision: "5",
      transactions: [transaction("old")],
    }));
    expect(revisionOf(page.current.state)).toBe("5");

    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    const authoritative = fetchMock.call("/api/state");
    expect(authoritative.url).toBe("/api/state");

    await page.act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    const advance = fetchMock.call("/api/reconciliation/advance");
    expect(advance.aborted).toBe(false);

    await resolveState(page, authoritative, makeState({ mode: "privy", revision: "9" }));
    expect(revisionOf(page.current.state)).toBe("9");
    expect(advance.aborted).toBe(true);

    await resolveState(page, advance, makeState({
      mode: "privy",
      revision: "8",
      transactions: [transaction("old")],
    }));
    expect(revisionOf(page.current.state)).toBe("9");
    expect(transactionIds(page.current.state)).toEqual([]);
  });

  it("evento SSE antigo depois de HTTP mais novo não regride a revisão", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "2" }));
    const source = sources.instances.at(-1)!;
    expect(source).toBeDefined();

    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    const authoritative = fetchMock.call("/api/state");
    await resolveState(page, authoritative, makeState({ revision: "4" }));
    expect(revisionOf(page.current.state)).toBe("4");

    await page.act(() => { source.emitState(makeState({ revision: "3", transactions: [transaction("stale")] })); });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("4");
    expect(transactionIds(page.current.state)).toEqual([]);

    await page.act(() => { source.emitState(makeState({ revision: "5", transactions: [transaction("fresh")] })); });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("5");
    expect(transactionIds(page.current.state)).toEqual(["fresh"]);
  });

  it("snapshot SSE de outra conta com revisão maior não troca a identidade", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "2", accountId: "account-a" }));
    const source = sources.instances.at(-1)!;

    await page.act(() => {
      source.emitState(makeState({ revision: "999", accountId: "account-b", transactions: [transaction("other")] }));
    });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("2");
    expect(transactionIds(page.current.state)).toEqual([]);

    const authoritative = fetchMock.call("/api/state");
    expect(authoritative.url).toBe("/api/state");
    await resolveState(page, authoritative, makeState({ revision: "3", accountId: "account-a" }));
    expect(revisionOf(page.current.state)).toBe("3");
  });

  it("troca de sessão na mesma conta adota identidade sem regredir dados do SSE", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({
      revision: "5",
      sessionId: SESSION_A,
      accountId: "account-a",
    }));
    const first = sources.instances.at(-1)!;
    await page.act(() => {
      first.emitState(makeState({
        revision: "9",
        sessionId: SESSION_A,
        accountId: "account-a",
        transactions: [transaction("kept")],
      }));
    });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("9");

    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    const probe = fetchMock.call("/api/state");
    await resolveState(page, probe, makeState({
      revision: "8",
      sessionId: SESSION_B,
      accountId: "account-a",
      transactions: [],
    }));

    expect(sessionOf(page.current.state)).toBe(SESSION_B);
    expect(revisionOf(page.current.state)).toBe("9");
    expect(transactionIds(page.current.state)).toEqual(["kept"]);
    expect(page.current.sessionGeneration).toBe(1);
    expect(page.current.sessionKey).toBe(`${SESSION_B}:1`);
    expect(first.closed).toBe(true);

    const second = sources.instances.at(-1)!;
    await page.act(() => {
      second.emitState(makeState({
        revision: "10",
        sessionId: SESSION_B,
        accountId: "account-a",
        transactions: [transaction("after")],
      }));
    });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("10");
    expect(transactionIds(page.current.state)).toEqual(["after"]);
  });

  it("reset invalida a geração e resposta de polling em voo não ressuscita tx", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({
      revision: "5",
      transactions: [transaction("old")],
    }));
    await page.act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const polling = fetchMock.call("/api/simulation/advance");

    const { pending: reset } = await start(page, () => page.current.perform("reset", "/api/simulation/reset"));
    expect(polling.aborted).toBe(true);
    expect(page.current.sessionGeneration).toBe(1);

    const resetCall = fetchMock.call("/api/simulation/reset");
    await page.act(async () => {
      resetCall.resolve(makeState({ revision: "10" }));
      await reset;
    });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("10");
    expect(transactionIds(page.current.state)).toEqual([]);

    await resolveState(page, polling, makeState({
      revision: "5",
      transactions: [transaction("old")],
    }));
    expect(revisionOf(page.current.state)).toBe("10");
    expect(transactionIds(page.current.state)).toEqual([]);
  });
});

describe("SSE, probe periódico e revalidação", () => {
  it("SSE com erro ocioso revalida GET, adota anônimo e limpa a UI", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "2" }));
    const source = sources.instances.at(-1)!;
    await page.act(() => { source.open(); });

    await page.act(() => { source.error(); });
    const authoritative = fetchMock.call("/api/state");
    expect(authoritative.url).toBe("/api/state");

    await resolveState(page, authoritative, anonymousState());
    expect(page.current.state?.user).toBeNull();
    expect(sessionOf(page.current.state)).toBeNull();
    expect(page.current.sessionKey).toBeNull();
    expect(page.current.sessionGeneration).toBe(1);
    expect(source.closed).toBe(true);
  });

  it("probe periódico detecta troca de cookie para a mesma conta com SSE vivo e remonta", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "2", sessionId: SESSION_A }));
    const first = sources.instances.at(-1)!;
    await page.act(() => { first.open(); });

    await page.act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    const probe = fetchMock.call("/api/state");
    expect(probe.url).toBe("/api/state");

    await resolveState(page, probe, makeState({ revision: "2", sessionId: SESSION_B }));
    expect(sessionOf(page.current.state)).toBe(SESSION_B);
    expect(page.current.sessionGeneration).toBe(1);
    expect(page.current.sessionKey).toBe(`${SESSION_B}:1`);
    expect(first.closed).toBe(true);
    const second = sources.instances.at(-1)!;
    expect(second).not.toBe(first);

    await page.act(() => {
      first.emitState(makeState({ revision: "999", sessionId: SESSION_A, transactions: [transaction("old")] }));
    });
    await page.flush();
    expect(sessionOf(page.current.state)).toBe(SESSION_B);
    expect(transactionIds(page.current.state)).toEqual([]);

    await page.act(() => {
      second.emitState(makeState({ revision: "3", sessionId: SESSION_B, transactions: [transaction("new")] }));
    });
    await page.flush();
    expect(transactionIds(page.current.state)).toEqual(["new"]);
  });

  it("fallback periódico usa backoff, focus/pageshow revalidam e cleanup não deixa timers/listeners", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "2" }));
    expect(fetchMock.stateCalls).toHaveLength(1);

    await page.act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
    expect(fetchMock.stateCalls).toHaveLength(1);
    await page.act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock.stateCalls).toHaveLength(2);
    await fail(page, fetchMock.stateCalls[1]);

    await page.act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(fetchMock.stateCalls).toHaveLength(2);
    await page.act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock.stateCalls).toHaveLength(3);
    await fail(page, fetchMock.stateCalls[2]);

    await page.act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(fetchMock.stateCalls).toHaveLength(3);
    await page.act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock.stateCalls).toHaveLength(4);
    await resolveState(page, fetchMock.stateCalls[3], makeState({ revision: "3" }));

    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    expect(fetchMock.stateCalls).toHaveLength(5);
    const focused = fetchMock.stateCalls[4];
    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    expect(fetchMock.stateCalls).toHaveLength(5);
    await resolveState(page, focused, makeState({ revision: "4" }));

    await page.act(() => { window.dispatchEvent(new Event("pageshow")); });
    expect(fetchMock.stateCalls).toHaveLength(6);
    await resolveState(page, fetchMock.stateCalls[5], makeState({ revision: "5" }));
    expect(revisionOf(page.current.state)).toBe("5");

    await page.unmount();
    const callsAfterUnmount = fetchMock.calls.length;
    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    await page.act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock.calls).toHaveLength(callsAfterUnmount);
  });

  it("polling de processamento usa backoff exponencial em outage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({
      mode: "privy",
      revision: "5",
      transactions: [transaction("pending")],
    }));

    await page.act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(fetchMock.calls.filter(({ url }) => url === "/api/reconciliation/advance")).toHaveLength(1);
    await fail(page, fetchMock.call("/api/reconciliation/advance"));
    const firstFallback = fetchMock.stateCalls.at(-1)!;
    expect(firstFallback.url).toBe("/api/state");
    await fail(page, firstFallback);
    expect(page.current.error).not.toBe("");

    await page.act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(fetchMock.calls.filter(({ url }) => url === "/api/reconciliation/advance")).toHaveLength(1);
    await page.act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock.calls.filter(({ url }) => url === "/api/reconciliation/advance")).toHaveLength(2);
    await fail(page, fetchMock.call("/api/reconciliation/advance", 1));
    const secondFallback = fetchMock.stateCalls.at(-1)!;
    expect(secondFallback.url).toBe("/api/state");
    await fail(page, secondFallback);

    await page.act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(fetchMock.calls.filter(({ url }) => url === "/api/reconciliation/advance")).toHaveLength(2);
    await page.act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock.calls.filter(({ url }) => url === "/api/reconciliation/advance")).toHaveLength(3);
    await resolveState(page, fetchMock.call("/api/reconciliation/advance", 2), makeState({
      mode: "privy",
      revision: "10",
      transactions: [transaction("pending")],
    }));
    expect(revisionOf(page.current.state)).toBe("10");
  });
});

describe("sessão, geração e operações correntes", () => {
  it("logout invalida antes, aborta requests em voo e ignora resposta/erro da sessão anterior", async () => {
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(useBridgeState);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "1", sessionId: SESSION_A }));
    const guardBefore = page.current.getSessionGuard();
    expect(guardBefore()).toBe(true);

    const { pending: mutationA } = await start(page, () => page.current.perform("network", "/api/simulation/network", { chainId: 11155111 }));
    const { pending: mutationB } = await start(page, () => page.current.perform("network", "/api/simulation/network", { chainId: 11155111 }));
    const callA = fetchMock.call("/api/simulation/network", 0);
    const callB = fetchMock.call("/api/simulation/network", 1);

    const { pending: logout } = await start(page, () => page.current.perform("logout", "/api/auth/logout"));
    expect(guardBefore()).toBe(false);
    expect(page.current.sessionGeneration).toBe(1);
    expect(page.current.sessionKey).toBeNull();
    expect(callA.aborted).toBe(true);
    expect(callB.aborted).toBe(true);

    const logoutCall = fetchMock.call("/api/auth/logout");
    await page.act(async () => {
      logoutCall.resolve(anonymousState());
      await logout;
    });
    await page.flush();
    expect(page.current.state?.user).toBeNull();
    expect(page.current.busy).toBeNull();

    await page.act(async () => {
      callA.resolve(makeState({ revision: "99", sessionId: SESSION_A }));
      expect(await mutationA).toBeNull();
    });
    await page.act(async () => {
      callB.reject(new Error("resposta antiga"));
      expect(await mutationB).toBeNull();
    });
    await page.flush();
    expect(page.current.error).toBe("");
    expect(page.current.state?.user).toBeNull();

    const { pending: login } = await start(page, () => page.current.perform("login", "/api/auth/login", { email: "a@example.test", code: "123456" }));
    const loginCall = fetchMock.call("/api/auth/login");
    await page.act(async () => {
      loginCall.resolve(makeState({ revision: "2", sessionId: SESSION_B }));
      await login;
    });
    await page.flush();
    expect(sessionOf(page.current.state)).toBe(SESSION_B);
    expect(page.current.sessionGeneration).toBe(2);
    expect(page.current.sessionKey).toBe(`${SESSION_B}:2`);
    expect(page.current.busy).toBeNull();
  });

  it("erro no logout mantém focus/probe capazes de revalidar e limpar a sessão", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "2", sessionId: SESSION_A }));
    const { pending: logout } = await start(page, () => page.current.perform("logout", "/api/auth/logout"));
    const logoutCall = fetchMock.call("/api/auth/logout");
    await page.act(async () => {
      logoutCall.reject(new Error("logout falhou"));
      expect(await logout).toBeNull();
    });
    await page.flush();
    expect(page.current.error).not.toBe("");
    expect(page.current.busy).toBeNull();
    expect(page.current.sessionGeneration).toBe(1);
    expect(page.current.sessionKey).toBe(`${SESSION_A}:1`);

    const reload = fetchMock.stateCalls.at(-1)!;
    expect(reload.url).toBe("/api/state");
    await fail(page, reload);

    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    const authoritative = fetchMock.stateCalls.at(-1)!;
    expect(authoritative).not.toBe(reload);
    await resolveState(page, authoritative, anonymousState());
    expect(page.current.state?.user).toBeNull();
    expect(page.current.sessionKey).toBeNull();
    expect(page.current.sessionGeneration).toBe(2);
  });

  it("guarda a sessão mesmo antes do commit e fica falsa após unmount", async () => {
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(useBridgeState);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "1", sessionId: SESSION_A }));
    const mountedGuard = page.current.getSessionGuard();
    expect(mountedGuard()).toBe(true);
    const beforeLogout = page.current.getSessionGuard();
    expect(beforeLogout()).toBe(true);

    const { pending: logout } = await start(page, () => page.current.perform("logout", "/api/auth/logout"));
    expect(beforeLogout()).toBe(false);
    expect(page.current.sessionKey).toBeNull();

    const logoutCall = fetchMock.call("/api/auth/logout");
    await page.act(async () => {
      logoutCall.resolve(anonymousState());
      await logout;
    });

    const anonymousGuard = page.current.getSessionGuard();
    expect(anonymousGuard()).toBe(false);
    await page.unmount();
    expect(mountedGuard()).toBe(false);
    expect(anonymousGuard()).toBe(false);
  });

  it("mutação antiga nunca troca identidade; GET autoritativo seguinte troca", async () => {
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(useBridgeState);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "1", sessionId: SESSION_A }));
    const { pending: mutation } = await start(page, () => page.current.perform("network", "/api/simulation/network", { chainId: 11155111 }));
    const call = fetchMock.call("/api/simulation/network");

    await page.act(async () => {
      call.resolve(makeState({ revision: "2", sessionId: SESSION_B }));
      expect(await mutation).toBeNull();
    });
    await page.flush();
    expect(sessionOf(page.current.state)).toBe(SESSION_A);
    expect(page.current.sessionGeneration).toBe(0);

    const authoritative = fetchMock.call("/api/state");
    expect(authoritative.url).toBe("/api/state");
    await resolveState(page, authoritative, makeState({ revision: "2", sessionId: SESSION_B }));
    expect(sessionOf(page.current.state)).toBe(SESSION_B);
    expect(page.current.sessionGeneration).toBe(1);
    expect(page.current.sessionKey).toBe(`${SESSION_B}:1`);
  });

  it("mudança externa de sessão limpa busy/error/notice da sessão anterior", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "1", sessionId: SESSION_A }));
    const source = sources.instances.at(-1)!;
    await page.act(() => {
      page.current.setBusy("op-A");
      page.current.setError("erro A");
      page.current.setNotice("aviso A");
    });
    expect(page.current.busy).toBe("op-A");

    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    const authoritative = fetchMock.call("/api/state");
    await resolveState(page, authoritative, makeState({ revision: "2", sessionId: SESSION_B }));

    expect(sessionOf(page.current.state)).toBe(SESSION_B);
    expect(page.current.sessionGeneration).toBe(1);
    expect(page.current.busy).toBeNull();
    expect(page.current.error).toBe("");
    expect(page.current.notice).toBe("");
    expect(source.closed).toBe(true);
  });

  it.each(["network", "reset"] as const)("operação %s recebe o snapshot atual quando HTTP fica stale atrás de SSE", async (kind) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({
      revision: "5",
      sessionId: SESSION_A,
      accountId: "account-a",
    }));
    const path = kind === "reset" ? "/api/simulation/reset" : "/api/simulation/network";
    const { pending: mutation } = await start(page, () => page.current.perform(
      kind, path, kind === "network" ? { chainId: 11155111 } : undefined,
    ));
    const call = fetchMock.call(path);
    const source = sources.instances.at(-1)!;

    await page.act(() => {
      source.emitState(makeState({
        revision: "9",
        sessionId: SESSION_A,
        accountId: "account-a",
        transactions: [transaction("new")],
      }));
    });
    await page.flush();

    let result: BridgeState | null = null;
    await page.act(async () => {
      call.resolve(makeState({ revision: "8", sessionId: SESSION_A, accountId: "account-a", transactions: [] }));
      result = (await mutation) as BridgeState | null;
    });
    await page.flush();

    expect(revisionOf(result)).toBe("9");
    expect(transactionIds(result)).toEqual(["new"]);
    expect(revisionOf(page.current.state)).toBe("9");
    expect(page.current.error).toBe("");
    expect(page.current.busy).toBeNull();
  });

  it("busy/error pertencem apenas à operação corrente", async () => {
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(useBridgeState);
    await page.flush();

    await resolveState(page, fetchMock.calls[0], makeState({ revision: "1", sessionId: SESSION_A }));
    const { pending: first } = await start(page, () => page.current.perform("first", "/api/simulation/network", { chainId: 11155111 }));
    const { pending: second } = await start(page, () => page.current.perform("second", "/api/simulation/network", { chainId: 11155111 }));
    const firstCall = fetchMock.call("/api/simulation/network", 0);
    const secondCall = fetchMock.call("/api/simulation/network", 1);

    await page.act(async () => {
      firstCall.resolve(makeState({ revision: "2", sessionId: SESSION_A }));
      expect(await first).toBeNull();
    });
    await page.flush();
    expect(revisionOf(page.current.state)).toBe("2");
    expect(page.current.busy).toBe("second");

    await page.act(async () => {
      secondCall.resolve(makeState({ revision: "3", sessionId: SESSION_A }));
      expect(await second).not.toBeNull();
    });
    await page.flush();
    expect(page.current.busy).toBeNull();

    const { pending: failing } = await start(page, () => page.current.perform("third", "/api/simulation/network", { chainId: 11155111 }));
    const failingCall = fetchMock.call("/api/simulation/network", 2);
    await page.act(async () => {
      failingCall.reject(new Error("falha corrente"));
      expect(await failing).toBeNull();
    });
    await page.flush();
    expect(page.current.error).toBe("falha corrente");
    expect(page.current.busy).toBeNull();
  });
});

describe("montagem React", () => {
  it("StrictMode mantém um único SSE ativo e limpa timers/listeners no unmount", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const sources = MockEventSource.install();
    const fetchMock = installFetch(new FetchMock());
    const page = mountHook(usePage, { strict: true });
    await page.flush();

    expect(fetchMock.stateCalls).toHaveLength(2);
    expect(fetchMock.stateCalls[0].aborted).toBe(true);
    await resolveState(page, fetchMock.stateCalls[1], makeState({ revision: "2" }));
    expect(revisionOf(page.current.state)).toBe("2");

    const active = sources.instances.filter(({ closed }) => !closed);
    expect(active).toHaveLength(1);
    expect(sources.instances).toHaveLength(1);
    await page.act(() => { active[0].open(); });

    await page.act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fetchMock.stateCalls).toHaveLength(2);

    const beforeUnmount = fetchMock.calls.length;
    const mountedGuard = page.current.getSessionGuard();
    expect(mountedGuard()).toBe(true);
    await page.unmount();
    expect(active[0].closed).toBe(true);
    expect(mountedGuard()).toBe(false);
    await page.act(() => { window.dispatchEvent(new Event("focus")); });
    await page.act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock.calls).toHaveLength(beforeUnmount);
  });
});
