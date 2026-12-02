"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createPrivateProofApi,
  generatePrivateProof,
  initialPrivateProofState,
  testTamperedPrivateProof,
  verifyPrivateProof,
} from "@/lib/client/private-proof-view";
import type {
  PrivateProofResult,
  PrivateProofState,
  SnapshotReference,
} from "@/lib/client/private-proof-view";

export interface PrivateProofModel {
  state: PrivateProofState;
  busy: boolean;
  generate: () => Promise<void>;
  verify: () => Promise<void>;
  testTamper: () => Promise<void>;
}

/**
 * Mantém a referência pública e a prova apenas nesta sessão de componente. Cada requisição
 * tem AbortController próprio; ao desmontar (inclusive na troca de conta por `key`), nada
 * mais atualiza a tela. O snapshot é sempre capturado antes da prova.
 */
export function usePrivateProof(): PrivateProofModel {
  const [state, setState] = useState<PrivateProofState>(initialPrivateProofState);
  const api = useMemo(() => createPrivateProofApi(), []);
  const reference = useRef<SnapshotReference | null>(null);
  const result = useRef<PrivateProofResult | null>(null);
  const controller = useRef<AbortController | null>(null);
  const active = useRef(true);
  const busy = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
      controller.current = null;
    };
  }, []);

  const begin = useCallback(() => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    return next;
  }, []);

  const isCurrent = useCallback((candidate: AbortController) =>
    active.current && !candidate.signal.aborted && controller.current === candidate, []);

  const settle = useCallback((candidate: AbortController) => {
    if (controller.current === candidate) controller.current = null;
    if (active.current) busy.current = false;
  }, []);

  const generate = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    const request = begin();
    reference.current = null;
    result.current = null;
    setState({ ...initialPrivateProofState, activity: "capturing" });
    try {
      const generated = await generatePrivateProof(api, request.signal, (captured) => {
        if (!isCurrent(request)) return;
        reference.current = captured;
        setState({ ...initialPrivateProofState, activity: "generating", reference: captured });
      });
      if (!isCurrent(request)) return;
      reference.current = generated.reference;
      result.current = generated.result;
      setState({
        activity: null,
        reference: generated.reference,
        result: generated.result,
        verification: null,
        tamper: null,
        error: "",
      });
    } catch (error) {
      if (!isCurrent(request)) return;
      setState((previous) => ({
        ...previous,
        activity: null,
        error: error instanceof Error ? error.message : "Não foi possível gerar a prova. Tente novamente.",
      }));
    } finally {
      settle(request);
    }
  }, [api, begin, isCurrent, settle]);

  const verify = useCallback(async () => {
    const captured = reference.current;
    const generated = result.current;
    if (!captured || !generated || busy.current) return;
    busy.current = true;
    const request = begin();
    setState((previous) => ({ ...previous, activity: "verifying", verification: null, error: "" }));
    try {
      const verification = await verifyPrivateProof(api, captured, generated, request.signal);
      if (!isCurrent(request)) return;
      setState((previous) => ({ ...previous, activity: null, verification, error: "" }));
    } catch (error) {
      if (!isCurrent(request)) return;
      setState((previous) => ({
        ...previous,
        activity: null,
        error: error instanceof Error ? error.message : "Não foi possível verificar a prova. Tente novamente.",
      }));
    } finally {
      settle(request);
    }
  }, [api, begin, isCurrent, settle]);

  const testTamper = useCallback(async () => {
    const captured = reference.current;
    const generated = result.current;
    if (!captured || !generated || busy.current) return;
    busy.current = true;
    const request = begin();
    setState((previous) => ({ ...previous, activity: "tampering", tamper: null, error: "" }));
    try {
      const check = await testTamperedPrivateProof(api, captured, generated, request.signal);
      if (!isCurrent(request)) return;
      setState((previous) => ({ ...previous, activity: null, tamper: check.verification, error: "" }));
    } catch (error) {
      if (!isCurrent(request)) return;
      setState((previous) => ({
        ...previous,
        activity: null,
        error: error instanceof Error ? error.message : "Não foi possível testar a adulteração. Tente novamente.",
      }));
    } finally {
      settle(request);
    }
  }, [api, begin, isCurrent, settle]);

  return { state, busy: state.activity !== null, generate, verify, testTamper };
}
