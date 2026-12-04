import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { BridgeState } from "@/lib/domain/contracts";
import { callApi } from "@/lib/client/api";
import type { ApplyBridgeState } from "@/lib/client/bridge-state-order";
import { OPEN_STATUSES } from "@/lib/client/bridge-view";

/** GET autoritativo periódico: detecta troca de cookie de sessão mesmo com SSE vivo. */
export const SESSION_PROBE_MS = 15_000;
/** Teto do backoff de polling/probe quando o servidor está indisponível. */
export const MAX_BACKOFF_MS = 30_000;

interface LiveUpdatesOptions {
  activeEmail: string | undefined;
  hasProcessing: boolean;
  privyMode: boolean;
  /** `${sessionId}:${sessionGeneration}`; muda em relogin/reset e reabre o SSE. */
  sessionKey: string | null;
  setState: ApplyBridgeState;
  setError: Dispatch<SetStateAction<string>>;
  /** Obrigatório: captura a sessão no início de cada efeito/requisição. */
  getSessionGuard: () => () => boolean;
}

type RevalidationOutcome = "applied" | "stale" | "failed" | "skipped";

/**
 * Atualizações em tempo real: SSE em `/api/events`, polling de processamento e GET autoritativo
 * periódico/focus/pageshow. SSE e polling nunca trocam a identidade; somente o GET autoritativo
 * pode adotar uma nova sessão/usuário.
 */
export function useLiveUpdates({
  activeEmail,
  hasProcessing,
  privyMode,
  sessionKey,
  setState,
  setError,
  getSessionGuard,
}: LiveUpdatesOptions) {
  const [sseLive, setSseLive] = useState(false);
  const revalidation = useRef<AbortController | null>(null);

  const revalidate = useCallback(async (): Promise<RevalidationOutcome> => {
    if (revalidation.current) return "skipped";
    const controller = new AbortController();
    revalidation.current = controller;
    const guard = getSessionGuard();
    try {
      const next = await callApi<BridgeState>("/api/state", { signal: controller.signal });
      if (controller.signal.aborted || !guard()) return "stale";
      const result = setState(next, "authoritative");
      return result === "applied" ? "applied" : result === "stale" ? "stale" : "failed";
    } catch (err) {
      if (controller.signal.aborted || !guard()) return "stale";
      return (err as Error).name === "AbortError" ? "stale" : "failed";
    } finally {
      if (revalidation.current === controller) revalidation.current = null;
    }
  }, [getSessionGuard, setState]);

  // SSE: o stream é recriado quando a identidade muda e o callback antigo nunca reaplica a conta anterior.
  useEffect(() => {
    if (!activeEmail || !sessionKey || typeof EventSource === "undefined") return;
    const guard = getSessionGuard();
    const source = new EventSource("/api/events");
    let disposed = false;
    const onOpen = () => {
      if (!disposed && guard()) setSseLive(true);
    };
    const onError = () => {
      if (disposed || !guard()) return;
      setSseLive(false); // o EventSource reconecta sozinho; o GET imediato confirma a sessão
      void revalidate();
    };
    const onState = (event: MessageEvent<string>) => {
      if (disposed || !guard()) return;
      let next: BridgeState;
      try { next = JSON.parse(event.data) as BridgeState; } catch { return; }
      const result = setState(next, "stream");
      if (result === "identity-mismatch" || result === "invalid") void revalidate();
    };
    source.onopen = onOpen;
    source.onerror = onError;
    source.addEventListener("state", onState as EventListener);
    return () => {
      disposed = true;
      source.removeEventListener("state", onState as EventListener);
      source.close();
      setSseLive(false);
    };
  }, [activeEmail, sessionKey, getSessionGuard, revalidate, setState]);

  // Probe autoritativo periódico, mesmo com SSE vivo: um relogin cross-tab na mesma conta troca
  // o cookie sem derrubar o stream antigo, e só o GET revela o novo `sessionId`.
  useEffect(() => {
    if (!activeEmail) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const schedule = (delay: number) => { timer = setTimeout(run, delay); };
    const run = async () => {
      if (cancelled) return;
      const outcome = await revalidate();
      if (cancelled) return;
      if (outcome === "failed") {
        failures += 1;
        schedule(Math.min(1_000 * 2 ** (failures - 1), MAX_BACKOFF_MS));
        return;
      }
      failures = 0;
      schedule(SESSION_PROBE_MS);
    };
    schedule(SESSION_PROBE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      revalidation.current?.abort();
      revalidation.current = null;
    };
  }, [activeEmail, sessionKey, revalidate]);

  // Voltar para a aba revalida a sessão imediatamente (inclusive após erro/lentidão do logout).
  useEffect(() => {
    if (!activeEmail) return;
    const onFocus = () => { void revalidate(); };
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onFocus);
    };
  }, [activeEmail, revalidate]);

  useEffect(() => {
    // No modo Privy o worker do servidor reconcilia e o SSE entrega; polling só como fallback.
    // No modo simulado o polling continua, pois é ele que avança a simulação.
    if (!hasProcessing || !activeEmail || !sessionKey) return;
    if (privyMode && sseLive) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    let failures = 0;
    const interval = privyMode ? 4_000 : 1_000;
    const schedule = (delay: number) => { timer = setTimeout(run, delay); };
    const run = async () => {
      if (cancelled) return;
      const guard = getSessionGuard();
      controller = new AbortController();
      let next: BridgeState;
      let source: "mutation" | "authoritative" = "mutation";
      try {
        if (privyMode) {
          try {
            next = await callApi<BridgeState>("/api/reconciliation/advance", { method: "POST", signal: controller.signal });
          } catch (err) {
            if (controller.signal.aborted) throw err;
            next = await callApi<BridgeState>("/api/state", { signal: controller.signal });
            source = "authoritative";
          }
        } else {
          next = await callApi<BridgeState>("/api/simulation/advance", { method: "POST", signal: controller.signal });
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted || !guard()) return;
        failures += 1;
        setError(err instanceof Error ? err.message : "Não foi possível atualizar a operação.");
        schedule(Math.min(1_000 * 2 ** (failures - 1), MAX_BACKOFF_MS));
        return;
      }
      if (cancelled || controller.signal.aborted || !guard()) return;
      failures = 0;
      const result = setState(next, source);
      if (result === "identity-mismatch" || result === "invalid") { void revalidate(); return; }
      if (result === "stale" || next.transactions.some((tx) => OPEN_STATUSES.has(tx.status))) schedule(interval);
    };
    schedule(interval);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [hasProcessing, activeEmail, privyMode, sseLive, sessionKey, getSessionGuard, revalidate, setError, setState]);
}
