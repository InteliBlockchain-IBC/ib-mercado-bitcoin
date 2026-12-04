// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BridgeState } from "../../src/lib/domain/contracts.ts";
import type { BridgeStateController } from "../../src/hooks/use-bridge-state.ts";
import type { PrivyFlow } from "../../src/hooks/use-privy-flow.ts";
import type { PrivySigner } from "../../src/components/privy/signer.ts";

vi.mock("../../src/hooks/use-bridge-state.ts", () => ({ useBridgeState: () => controller }));
vi.mock("../../src/hooks/use-live-updates.ts", () => ({ useLiveUpdates: () => undefined }));
vi.mock("../../src/hooks/use-privy-flow.ts", () => ({ usePrivyFlow: () => privy }));
vi.mock("../../src/hooks/use-login-flow.ts", () => ({ useLoginFlow: () => auth }));
vi.mock("../../src/components/privy/privy-loader.tsx", () => ({ PrivyLoader: () => null }));
import Home from "../../src/app/page.tsx";

let root: Root;
let container: HTMLDivElement;
let controller: BridgeStateController;
let privy: PrivyFlow;
const auth = {
  loginStep: "code", email: "page@example.test", code: "",
  setEmail: vi.fn(), setCode: vi.fn(), setLoginStep: vi.fn(),
  requestCode: vi.fn(), login: vi.fn(),
};

function state(): BridgeState {
  return {
    mode: "simulated", privyAppId: null, sessionId: "session-a",
    snapshot: { accountId: "account-a", revision: "1" },
    user: { email: "page@example.test" },
    network: { name: "Sepolia", chainId: 11155111, connectedChainId: 11155111 },
    wallet: { active: false, address: null, ownerAddress: null, simulated: true, smartAccount: null },
    balances: { custodialAvailable: "10000.00", custodialReserved: "0.00", walletAvailable: "0.00", walletReserved: "0.00", custodialRemainderMicros: "0", walletRemainderMicros: "0", total: "10000.00" },
    transactions: [], reconciliation: { balanced: true, initialMicros: "10000000000", currentMicros: "10000000000", differenceMicros: "0" },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  controller = {
    state: state(), setState: vi.fn(), loading: false, requestReload: vi.fn(), busy: null,
    setBusy: vi.fn(), error: "", setError: vi.fn(), notice: "", setNotice: vi.fn(),
    controllers: { current: new Set() }, perform: vi.fn(), getSessionGuard: () => () => true,
    sessionGeneration: 0, sessionKey: "session-a:0",
  };
  privy = { signer: null, setSigner: vi.fn(), pendingHashes: {}, smartAccountAddress: null,
    ownerAddress: null, walletMismatch: false, signerReady: false, aaStatus: null,
    needsGas: false, refreshAaStatus: vi.fn(), connectWallet: vi.fn(), signTransaction: vi.fn() };
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

async function render() { await act(async () => root.render(createElement(Home))); }

test("snapshot proof controls are unavailable during reset and return empty after it", async () => {
  await render();
  expect(container.textContent).toContain("Gerar prova");
  controller = { ...controller, busy: "reset", sessionGeneration: 1, sessionKey: "session-a:1" };
  await render();
  expect(container.textContent).not.toContain("Gerar prova");
  controller = { ...controller, busy: null, state: { ...state(), snapshot: { accountId: "account-a", revision: "2" } } };
  await render();
  expect(container.textContent).toContain("Nenhuma prova gerada nesta sessão.");
});

test("late Privy logout cannot clear a newer login flow or notice", async () => {
  const sdkLogout = Promise.withResolvers<void>();
  const signer: PrivySigner = {
    ready: true, authenticated: true, ownerAddress: `0x${"11".repeat(20)}`,
    login: vi.fn(), logout: () => sdkLogout.promise, getAccessToken: vi.fn(),
    getSmartAccountStatus: vi.fn(), sendUserOperation: vi.fn(),
  };
  privy = { ...privy, signer };
  const anonymous: BridgeState = { ...state(), user: null, sessionId: null, snapshot: null };
  controller = { ...controller, perform: vi.fn(async () => anonymous) };
  await render();
  await act(async () => {
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Sair da conta"]');
    expect(button).not.toBeNull(); button!.click();
    await Promise.resolve();
  });
  controller = { ...controller, state: anonymous, sessionKey: null, sessionGeneration: 1, notice: "Código da nova tentativa pronto." };
  await render();
  auth.setLoginStep.mockClear(); vi.mocked(controller.setNotice).mockClear();
  await act(async () => { sdkLogout.resolve(); await Promise.resolve(); });
  expect(auth.setLoginStep).not.toHaveBeenCalled();
  expect(controller.setNotice).not.toHaveBeenCalled();
});
