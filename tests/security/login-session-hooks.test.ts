// @vitest-environment happy-dom
import { act, createElement, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useLoginFlow } from "../../src/hooks/use-login-flow.ts";
import { anonymousState } from "../../src/lib/domain/ledger.ts";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

async function mountLogin() {
  const controllers = { current: new Set<AbortController>() };
  const setBusy = vi.fn();
  const setError = vi.fn();
  const setNotice = vi.fn();
  const perform = vi.fn();
  let flow!: ReturnType<typeof useLoginFlow>;
  function Login() {
    flow = useLoginFlow({ controllers, setBusy, setError, setNotice, perform });
    return createElement("span", null, flow.loginStep);
  }
  await act(async () => root.render(createElement(Login)));
  return { controllers, perform, setBusy, setError, setNotice, get flow() { return flow; } };
}

for (const aborted of [false, true]) {
  test(`request-code ${aborted ? "ignores an aborted response" : "advances the current login"}`, async () => {
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn(() => response.promise));
    const mounted = await mountLogin();
    let pending!: Promise<void>;
    await act(async () => { pending = mounted.flow.requestCode({ preventDefault() {} } as FormEvent); });
    if (aborted) for (const controller of mounted.controllers.current) controller.abort();
    await act(async () => {
      response.resolve(Response.json({ demoCode: "123456" }));
      await pending;
    });
    expect(mounted.flow.loginStep).toBe(aborted ? "email" : "code");
    expect(mounted.setNotice).toHaveBeenCalledTimes(aborted ? 0 : 1);
    expect(mounted.setError).toHaveBeenCalledTimes(1);
  });
}

for (const aborted of [false, true]) {
  test(`request-code ${aborted ? "ignores a canceled network error" : "shows a current network error"}`, async () => {
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", vi.fn(() => response.promise));
    const mounted = await mountLogin();
    let pending!: Promise<void>;
    await act(async () => { pending = mounted.flow.requestCode({ preventDefault() {} } as FormEvent); });
    if (aborted) for (const controller of mounted.controllers.current) controller.abort();
    await act(async () => { response.reject(new Error("offline")); await pending; });
    expect(mounted.flow.loginStep).toBe("email");
    expect(mounted.setError).toHaveBeenCalledTimes(aborted ? 1 : 2);
    expect(mounted.setBusy).toHaveBeenCalledTimes(aborted ? 1 : 2);
    expect(mounted.setNotice).not.toHaveBeenCalled();
  });
}

for (const success of [false, true]) {
  test(`login ${success ? "clears a successful challenge" : "preserves the challenge when not applied"}`, async () => {
    const mounted = await mountLogin();
    await act(async () => { mounted.flow.setEmail("login@example.test"); mounted.flow.setCode("123456"); });
    mounted.perform.mockResolvedValue(success
      ? { ...anonymousState(), user: { email: "login@example.test" }, sessionId: "session", snapshot: { accountId: "account", revision: "0" } }
      : null);
    await act(async () => { await mounted.flow.login({ preventDefault() {} } as FormEvent); });
    expect(mounted.perform).toHaveBeenCalledWith("login", "/api/auth/login", { email: "login@example.test", code: "123456" });
    expect(mounted.flow.code).toBe(success ? "" : "123456");
    expect(mounted.setNotice).toHaveBeenCalledTimes(success ? 1 : 0);
  });
}
