"use client";

import { useCallback, useState } from "react";
import { Icon } from "@/components/icon";
import {
  formatReservationAmount,
  formatReservationMicros,
  reservationCliGuidance,
  reservationDirectionLabels,
  reservationModeLabels,
} from "@/lib/client/reservation-proof-view";
import type {
  ReservationExpected,
  ReservationProofState,
} from "@/lib/client/reservation-proof-view";
import { useReservationProof } from "@/hooks/use-reservation-proof";

export type ReservationCopyStatus = "idle" | "copied" | "failed";

export interface ReservationProofPanelViewProps {
  operationId: string;
  state: ReservationProofState;
  copyStatus?: ReservationCopyStatus;
  onGenerate: () => void;
  onRefresh: () => void;
  onDownloadCertificate: () => void;
  onDownloadExpected: () => void;
  onCopyGuidance: () => void;
}

function referenceRows(expected: ReservationExpected, keyId: string) {
  return (
    <>
      <div>
        <dt>operationId</dt>
        <dd><code className="private-proof-digest">{expected.operationId}</code></dd>
      </div>
      <div>
        <dt>ledgerId</dt>
        <dd><code className="private-proof-digest">{expected.ledgerId}</code></dd>
      </div>
      <div>
        <dt>accountId</dt>
        <dd><code className="private-proof-digest">{expected.accountId}</code></dd>
      </div>
      <div>
        <dt>Chave do emissor (keyId)</dt>
        <dd><code className="private-proof-digest">{keyId}</code></dd>
      </div>
      <div>
        <dt>Modo</dt>
        <dd>{reservationModeLabels[expected.mode]}</dd>
      </div>
      <div>
        <dt>Valor reservado</dt>
        <dd>
          {formatReservationAmount(expected.amountMicros)} Mock USDC
          <small>{formatReservationMicros(expected.amountMicros)} micros</small>
        </dd>
      </div>
      <div>
        <dt>Direção</dt>
        <dd>{reservationDirectionLabels[expected.direction]}</dd>
      </div>
    </>
  );
}

/**
 * Apresentação pura do painel do comprovante dentro do detalhe da operação. Não baixa nada
 * sozinha e não chama a conferência do servidor de verificação independente.
 */
export function ReservationProofPanelView({
  operationId,
  state,
  copyStatus = "idle",
  onGenerate,
  onRefresh,
  onDownloadCertificate,
  onDownloadExpected,
  onCopyGuidance,
}: ReservationProofPanelViewProps) {
  const response = state.response;
  const captured = response?.status === "captured" ? response : null;
  const ready = response?.status === "ready" ? response : null;
  const reference = captured ?? ready;
  const busy = state.activity !== null;
  const waiting = state.activity === "loading" || (response === null && state.error === "");
  const titleId = `reservation-proof-title-${operationId}`;

  return (
    <section className="panel private-proof-panel reservation-proof-panel" aria-labelledby={titleId} aria-busy={busy || undefined}>
      <div className="panel-heading">
        <div>
          <h2 id={titleId}>Comprovante privado da reserva</h2>
          <p>Atestação assinada da transição de saldo desta reserva.</p>
        </div>
        <span className="private-proof-mark" aria-hidden="true"><Icon name="shield" size={18}/></span>
      </div>

      <p className="private-proof-note">Operação (tx.id) <code className="private-proof-digest">{operationId}</code></p>

      {state.activity ? (
        <div className="private-proof-processing" role="status" aria-live="polite">
          <Icon name="clock" size={16}/>
          <span>{state.activity === "generating" ? "Gerando e conferindo o comprovante..." : "Consultando a captura assinada desta operação..."}</span>
        </div>
      ) : null}

      {state.error ? (
        <div className="message message-error private-proof-error" role="alert">
          <Icon name="info" size={16}/>
          <span>{state.error}</span>
        </div>
      ) : null}

      {waiting ? (
        <div className="private-proof-empty">
          <span className="private-proof-empty-icon"><Icon name="clock" size={20}/></span>
          <div>
            <strong>Consultando a captura desta operação.</strong>
            <p>O comprovante só existe quando uma captura assinada foi gravada junto com a reserva.</p>
          </div>
        </div>
      ) : null}

      {response?.status === "unavailable" ? (
        <div className="private-proof-empty">
          <span className="private-proof-empty-icon"><Icon name="info" size={20}/></span>
          <div>
            <strong>Sem captura assinada disponível para esta operação.</strong>
            <p>A operação pode ser anterior à ativação do comprovante, estar com a captura removida ou estar com o emissor indisponível. Esta resposta não distingue esses casos e nada é gerado a partir do saldo atual.</p>
          </div>
        </div>
      ) : null}

      {reference ? (
        <>
          <div className={ready ? "private-proof-result valid" : "private-proof-status"} role="status" aria-live="polite">
            <Icon name={ready ? "check" : "shield"} size={16}/>
            <span>
              {ready
                ? "Certificado pronto. O servidor conferiu a prova antes de guardá-lo. A verificação independente é feita pela CLI, com a chave pública recebida por outro canal."
                : "Captura assinada disponível. Confira os valores de referência antes de gerar o certificado."}
            </span>
          </div>

          <dl className="private-proof-details">
            {referenceRows(reference.expected, reference.keyId)}
            {ready ? (
              <div>
                <dt>Certificado</dt>
                <dd>
                  {ready.certificateBytes} bytes
                  <small>{`${operationId}.certificate.json`}</small>
                </dd>
              </div>
            ) : null}
          </dl>

          {captured ? (
            <p className="private-proof-note">Anote ou baixe o expected antes de gerar. A chave pública do emissor deve ser recebida por um canal separado; o certificado não a inclui.</p>
          ) : null}

          <div className="private-proof-actions">
            <button
              type="button"
              className="button primary small"
              aria-disabled={busy || undefined}
              onClick={() => { if (!busy) (ready ? onDownloadCertificate : onGenerate)(); }}
            >
              {ready ? "Baixar certificado" : state.activity === "generating" ? "Gerando..." : "Gerar comprovante"}
            </button>
            <button type="button" className="button secondary small" onClick={onDownloadExpected} disabled={busy}>
              Baixar expected
            </button>
          </div>

          <div className="private-proof-limits">
            <h3>Verificação independente</h3>
            <p className="private-proof-note">Execute a CLI no repositório, com o certificado, o expected e a chave pública recebida por canal separado. Substitua CAMINHO_DA_CHAVE_PUBLICA.pem pelo arquivo recebido.</p>
            <pre className="private-proof-note" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><code>{reservationCliGuidance(operationId)}</code></pre>
            <div className="private-proof-actions">
              <button type="button" className="button secondary small" onClick={onCopyGuidance}>
                Copiar comando da CLI
              </button>
              {copyStatus === "copied" ? <span className="private-proof-note" role="status">Comando copiado.</span> : null}
              {copyStatus === "failed" ? <span className="private-proof-note" role="alert">Não foi possível copiar o comando. Selecione o texto acima.</span> : null}
            </div>
          </div>
        </>
      ) : null}

      <div className="private-proof-actions">
        <button type="button" className="button secondary small" aria-disabled={busy || undefined} onClick={() => { if (!busy) onRefresh(); }}>
          {response?.status === "unavailable" || (!response && state.error) ? "Consultar novamente" : "Atualizar estado"}
        </button>
      </div>

      <div className="private-proof-limits">
        <h3>O que o comprovante cobre</h3>
        <ul>
          <li>Atesta a transição de saldo registrada na captura assinada desta reserva.</li>
          <li>Não comprova que a transferência foi enviada, recebida ou liquidada.</li>
          <li>Não comprova o saldo atual da conta nem a solvência do emissor.</li>
          <li>Operações sem captura ficam indisponíveis; o comprovante não é reconstruído a partir do saldo atual.</li>
        </ul>
        <p className="private-proof-note">O estado financeiro desta operação continua no resumo acima e segue o próprio ciclo. O comprovante é baixado manualmente a partir desta aba; nada é enviado a terceiros.</p>
      </div>
    </section>
  );
}

export interface ReservationProofPanelProps {
  operationId: string;
  sessionKey: string;
}

/** Container do painel: liga a sessão da operação ao hook e ao clipboard do navegador. */
export function ReservationProofPanel({ operationId, sessionKey }: ReservationProofPanelProps) {
  const proof = useReservationProof(operationId, sessionKey);
  const [copyStatus, setCopyStatus] = useState<ReservationCopyStatus>("idle");

  const copyGuidance = useCallback(async () => {
    try {
      if (!navigator.clipboard) throw new Error("CLIPBOARD_UNAVAILABLE");
      await navigator.clipboard.writeText(reservationCliGuidance(operationId));
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }, [operationId]);

  return (
    <ReservationProofPanelView
      operationId={operationId}
      state={proof.state}
      copyStatus={copyStatus}
      onGenerate={() => void proof.generate()}
      onRefresh={() => void proof.refresh()}
      onDownloadCertificate={proof.downloadCertificate}
      onDownloadExpected={proof.downloadExpected}
      onCopyGuidance={() => void copyGuidance()}
    />
  );
}
