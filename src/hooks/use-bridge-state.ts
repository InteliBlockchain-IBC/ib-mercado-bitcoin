import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { BridgeState } from "@/lib/domain/contracts";
import { callApi } from "@/lib/client/api";
import {
  decideSnapshotApplication,
  readStateIdentity,
  type ApplyBridgeState,
  type SnapshotApplyResult,
  type SnapshotSource,
} from "@/lib/client/bridge-state-order";

export interface Perform {
  (key: string, url: string, body?: object, extraHeaders?: Record<string, string>): Promise<BridgeState | null>;
}

export interface BridgeStateController {
  state: BridgeState | null;
  setState: ApplyBridgeState;
  loading: boolean;
  requestReload: () => void;
  busy: string | null;
  setBusy: Dispatch<SetStateAction<string | null>>;
  error: string;
  setError: Dispatch<SetStateAction<string>>;
  notice: string;
  setNotice: Dispatch<SetStateAction<string>>;
  /** Controladores de requisições em andamento, abortados ao desmontar ou invalidar a sessão. */
  controllers: RefObject<Set<AbortController>>;
  perform: Perform;
  /** Captura geração + sessão; o closure fica falso após logout/login/reset/troca/anon/unmount. */
  getSessionGuard: () => () => boolean;
  /** Incrementa no início de login/logout/reset e em mudança autoritativa de sessão. */
  sessionGeneration: number;
  /** Identidade adotada para remontar consumidores: `${sessionId}:${sessionGeneration}`. */
  sessionKey: string | null;
}

type ActionKind = "login" | "logout" | "reset" | "mutation";

function actionKind(url: string): ActionKind {
  if (url === "/api/auth/login") return "login";
  if (url === "/api/auth/logout") return "logout";
  if (url === "/api/simulation/reset") return "reset";
  return "mutation";
}

interface SessionIdentity {
  sessionId: string | null;
  email: string | null;
}

const NO_SESSION: SessionIdentity = { sessionId: null, email: null };

/**
 * Estado da conta (`/api/state`), mensagens de erro/aviso, ação em andamento (`busy`) e o
 * helper `perform`, que envia um POST e aplica o novo estado devolvido pelo servidor.
 *
 * A geração da sessão é invalidada de forma síncrona (ref, antes do commit do React) no início de
 * login/logout/reset e quando um GET autoritativo troca `sessionId`/usuário. Respostas, erros e
 * `finally` de operações antigas nunca alteram estado, `busy` ou mensagens da operação corrente.
 */
export function useBridgeState(): BridgeStateController {
  const [state, commitState] = useState<BridgeState | null>(null);
  const stateRef = useRef<BridgeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const controllers = useRef(new Set<AbortController>());
  const mountedRef = useRef(true);
  const operationRef = useRef(0);
  const generationRef = useRef(0);
  const [generation, setGeneration] = useState(0);
  const [session, setSession] = useState<SessionIdentity>(NO_SESSION);
  const sessionRef = useRef<SessionIdentity>(NO_SESSION);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      operationRef.current += 1;
      for (const controller of controllers.current) controller.abort();
      controllers.current.clear();
    };
  }, []);

  const invalidate = useCallback((options: { clearSession: boolean }) => {
    generationRef.current += 1;
    setGeneration(generationRef.current);
    operationRef.current += 1;
    for (const controller of controllers.current) controller.abort();
    controllers.current.clear();
    setBusy(null);
    setLoading(false);
    setError("");
    setNotice("");
    if (options.clearSession) {
      sessionRef.current = NO_SESSION;
      setSession(NO_SESSION);
    }
  }, []);

  const adopt = useCallback((next: BridgeState) => {
    const identity: SessionIdentity = {
      sessionId: next.sessionId,
      email: next.user?.email ?? null,
    };
    sessionRef.current = identity;
    setSession(identity);
    stateRef.current = next;
    commitState(next);
  }, []);

  const applyInternal = useCallback((
    next: BridgeState | null,
    source: SnapshotSource,
    allowSessionChange: boolean,
  ): SnapshotApplyResult => {
    if (!mountedRef.current) return "ignored";
    if (!next) return "invalid";
    const decision = decideSnapshotApplication(stateRef.current, next, source);
    if (decision === "reject-invalid") return "invalid";
    if (decision === "reject-stale") return "stale";
    if (decision === "reject-identity") return "identity-mismatch";

    if (source !== "authoritative") {
      const trusted = sessionRef.current;
      const incoming = readStateIdentity(next);
      if (trusted.sessionId === null || trusted.email === null
        || incoming.sessionId !== trusted.sessionId || incoming.email !== trusted.email) {
        return "identity-mismatch";
      }
    }
    if (decision === "adopt-session") {
      if (!allowSessionChange) invalidate({ clearSession: true });
      const current = stateRef.current;
      if (!current) return "invalid";
      // Identidade nova, dados preservados: o SSE pode ter aplicado revisão maior que o GET.
      adopt({ ...current, sessionId: next.sessionId, user: next.user ?? current.user });
      return "applied";
    }
    if (decision === "apply-session-change" && !allowSessionChange) {
      // Só GET/login/logout explícitos trocam identidade. A resposta da própria ação de
      // identidade já invalidou no início; qualquer outra troca invalida antes de adotar.
      invalidate({ clearSession: true });
    }
    adopt(next);
    return "applied";
  }, [adopt, invalidate]);

  const applySnapshot = useCallback(
    (next: BridgeState | null, source: SnapshotSource = "mutation"): SnapshotApplyResult =>
      applyInternal(next, source, false),
    [applyInternal],
  );

  const requestReload = useCallback(() => setReload((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    controllers.current.add(controller);
    const launchGeneration = generationRef.current;
    setLoading(true);
    callApi<BridgeState>("/api/state", { signal: controller.signal })
      .then((next) => {
        controllers.current.delete(controller);
        if (controller.signal.aborted || !mountedRef.current || launchGeneration !== generationRef.current) return;
        applySnapshot(next, "authoritative");
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || !mountedRef.current || launchGeneration !== generationRef.current) return;
        if ((err as Error).name !== "AbortError") {
          setError("Não foi possível carregar a conta. Verifique se o servidor local está disponível.");
        }
      })
      .finally(() => {
        controllers.current.delete(controller);
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      controllers.current.delete(controller);
    };
  }, [reload, applySnapshot]);

  const getSessionGuard = useCallback(() => {
    const capturedGeneration = generationRef.current;
    const capturedSession = { ...sessionRef.current };
    return () => mountedRef.current
      && capturedSession.sessionId !== null
      && capturedSession.email !== null
      && generationRef.current === capturedGeneration
      && sessionRef.current.sessionId === capturedSession.sessionId
      && sessionRef.current.email === capturedSession.email;
  }, []);

  const perform = useCallback(async (
    key: string,
    url: string,
    body?: object,
    extraHeaders?: Record<string, string>,
  ): Promise<BridgeState | null> => {
    const kind = actionKind(url);
    const identityAction = kind !== "mutation";
    const previousSession = { ...sessionRef.current };
    if (identityAction) invalidate({ clearSession: kind !== "reset" });
    const operation = ++operationRef.current;
    const launchGeneration = generationRef.current;
    const expectedSession = sessionRef.current.sessionId;
    const expectedEmail = sessionRef.current.email;
    const expectedAccount = stateRef.current?.snapshot?.accountId ?? null;
    const controller = new AbortController();
    controllers.current.add(controller);
    setBusy(key);
    setError("");
    setNotice("");
    try {
      const next = await callApi<BridgeState>(url, {
        method: "POST",
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: extraHeaders,
        signal: controller.signal,
      });
      controllers.current.delete(controller);
      if (!mountedRef.current || launchGeneration !== generationRef.current || controller.signal.aborted) return null;
      const currentOperation = operation === operationRef.current;

      let result: SnapshotApplyResult;
      if (kind === "reset") {
        const nextSession = next.sessionId;
        const nextEmail = next.user?.email ?? null;
        const nextAccount = next.snapshot?.accountId ?? null;
        if (nextSession !== expectedSession || nextEmail !== expectedEmail
          || (expectedAccount !== null && nextAccount !== expectedAccount)) {
          requestReload();
          return null;
        }
        result = applyInternal(next, "mutation", false);
      } else if (identityAction) {
        result = applyInternal(next, "authoritative", true);
      } else {
        result = applyInternal(next, "mutation", false);
      }
      if (result === "applied") return currentOperation ? next : null;
      if (result === "stale" && (kind === "mutation" || kind === "reset") && currentOperation) {
        const current = stateRef.current;
        if (current && expectedSession !== null && expectedEmail !== null && expectedAccount !== null
          && current.sessionId === expectedSession
          && (current.user?.email ?? null) === expectedEmail
          && current.snapshot?.accountId === expectedAccount) {
          // HTTP 200 suplantado por SSE mais novo da mesma sessão/conta: o caller recebe o
          // snapshot atual, sem reaplicar a resposta velha nem exibir erro falso.
          return current;
        }
      }
      if (result === "identity-mismatch" || result === "invalid") requestReload();
      return null;
    } catch (err) {
      if (!mountedRef.current || launchGeneration !== generationRef.current) return null;
      if (operation !== operationRef.current) return null;
      setError(err instanceof Error ? err.message : "Não foi possível concluir a ação.");
      if (kind === "logout" && previousSession.sessionId !== null && previousSession.email !== null) {
        // Logout não confirmado: mantém a sessão anterior visível, mas numa geração nova, até o
        // GET autoritativo decidir se ela ainda existe.
        sessionRef.current = previousSession;
        setSession(previousSession);
      }
      if (identityAction) requestReload();
      return null;
    } finally {
      controllers.current.delete(controller);
      if (mountedRef.current && operation === operationRef.current && launchGeneration === generationRef.current) {
        setBusy(null);
      }
    }
  }, [applyInternal, invalidate, requestReload]);

  return {
    state,
    setState: applySnapshot,
    loading,
    requestReload,
    busy,
    setBusy,
    error,
    setError,
    notice,
    setNotice,
    controllers,
    perform,
    getSessionGuard,
    sessionGeneration: generation,
    sessionKey: session.sessionId !== null && session.email !== null
      ? `${session.sessionId}:${generation}`
      : null,
  };
}
