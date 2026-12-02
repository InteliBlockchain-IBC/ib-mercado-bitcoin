"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  createReservationProofApi,
  createReservationProofSession,
} from "@/lib/client/reservation-proof-view";
import type {
  ReservationProofFile,
  ReservationProofState,
} from "@/lib/client/reservation-proof-view";

export interface ReservationProofModel {
  state: ReservationProofState;
  busy: boolean;
  generate: () => Promise<void>;
  refresh: () => Promise<void>;
  downloadCertificate: () => void;
  downloadExpected: () => void;
}

function saveReservationFile(file: ReservationProofFile): void {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("O download não está disponível neste ambiente.");
  }
  const url = URL.createObjectURL(new Blob([file.content], { type: file.mime }));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.filename;
    anchor.rel = "noopener";
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/**
 * Uma sessão por par tx.id + identidade/geração. Quando qualquer um muda, a sessão anterior
 * é destruída, aborta a requisição pendente e não publica resposta nem download atrasados.
 */
export function useReservationProof(operationId: string, sessionKey: string): ReservationProofModel {
  const api = useMemo(() => createReservationProofApi(), []);
  const session = useMemo(() => createReservationProofSession({
    operationId,
    sessionKey,
    api,
    save: saveReservationFile,
  }), [api, operationId, sessionKey]);
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  useEffect(() => {
    session.start();
    return () => session.destroy();
  }, [session]);

  const generate = useCallback(() => session.generate(), [session]);
  const refresh = useCallback(() => session.refresh(), [session]);
  const downloadCertificate = useCallback(() => session.downloadCertificate(), [session]);
  const downloadExpected = useCallback(() => session.downloadExpected(), [session]);

  return {
    state,
    busy: state.activity !== null,
    generate,
    refresh,
    downloadCertificate,
    downloadExpected,
  };
}
