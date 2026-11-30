"use client";

import { Icon } from "@/components/icon";
import { formatTime } from "@/lib/client/format";
import { formatMicros, formatPublicTotal } from "@/lib/client/private-proof-view";
import type { PrivateProofActivity, PrivateProofState } from "@/lib/client/private-proof-view";
import { usePrivateProof } from "@/hooks/use-private-proof";

const activityLabels: Record<PrivateProofActivity, string> = {
  capturing: "Capturando a referência do snapshot...",
  generating: "Gerando a prova...",
  verifying: "Verificando a prova...",
  tampering: "Testando a adulteração...",
};

export interface PrivateProofPanelViewProps {
  state: PrivateProofState;
  onGenerate: () => void;
  onVerify: () => void;
  onTestTamper: () => void;
}

/**
 * Apresentação pura do painel, sem hooks de rede, para render SSR e testes de estado.
 * A prova só aparece depois de uma referência capturada; nenhum campo privado é exibido.
 */
export function PrivateProofPanelView({ state, onGenerate, onVerify, onTestTamper }: PrivateProofPanelViewProps) {
  const reference = state.reference;
  const result = state.result;
  const hasProof = reference !== null && result !== null;
  const busy = state.activity !== null;

  return (
    <section className="panel private-proof-panel" aria-labelledby="private-proof-title">
      <div className="panel-heading">
        <div>
          <h2 id="private-proof-title">Prova privada de saldos (ZK)</h2>
          <p>Um retrato dos saldos do simulador, sem revelar como o total se divide entre conta e wallet.</p>
        </div>
        <span className="private-proof-mark" aria-hidden="true"><Icon name="shield" size={18}/></span>
      </div>

      {state.activity ? (
        <div className="private-proof-processing" role="status" aria-live="polite">
          <Icon name="clock" size={16}/>
          <span>{activityLabels[state.activity]}</span>
        </div>
      ) : null}

      {state.error ? (
        <div className="message message-error private-proof-error" role="alert">
          <Icon name="info" size={16}/>
          <span>{state.error}</span>
        </div>
      ) : null}

      {!reference && !busy && !state.error ? (
        <div className="private-proof-empty">
          <span className="private-proof-empty-icon"><Icon name="shield" size={20}/></span>
          <div>
            <strong>Nenhuma prova gerada nesta sessão.</strong>
            <p>A prova parte de um snapshot capturado agora. A referência pública fica nesta aba e é usada na verificação. Ela não comprova a origem dos fundos nem o saldo depois de novas movimentações.</p>
          </div>
        </div>
      ) : null}

      {reference && result ? (
        <>
          {!busy && !state.verification && !state.tamper ? (
            <div className="private-proof-status" role="status" aria-live="polite">
              <Icon name="shield" size={16}/>
              <span>Prova gerada. Ainda não verificada.</span>
            </div>
          ) : null}

          {state.verification ? (
            <div
              className={`private-proof-result ${state.verification.valid ? "valid" : "invalid"}`}
              role={state.verification.valid ? "status" : "alert"}
              aria-live={state.verification.valid ? "polite" : undefined}
            >
              <Icon name={state.verification.valid ? "check" : "close"} size={16}/>
              <span>
                {state.verification.valid
                  ? "Verificação válida. O servidor aceitou a prova para a referência capturada."
                  : "Verificação inválida. O servidor recusou a prova para a referência capturada."}
              </span>
            </div>
          ) : null}

          {state.tamper ? (
            <div
              className={`private-proof-result ${state.tamper.valid ? "tamper-accepted" : "tamper-rejected"}`}
              role={state.tamper.valid ? "alert" : "status"}
              aria-live={state.tamper.valid ? undefined : "polite"}
            >
              <Icon name={state.tamper.valid ? "info" : "shield"} size={16}/>
              <span>
                {state.tamper.valid
                  ? "Falha de verificação: o servidor aceitou uma prova adulterada. O resultado não é confiável."
                  : "Adulteração rejeitada. O servidor recusou a prova com um byte alterado."}
              </span>
            </div>
          ) : null}

          <dl className="private-proof-details">
            <div>
              <dt>Snapshot</dt>
              <dd><code className="private-proof-digest">{reference.expected.snapshotId}</code></dd>
            </div>
            <div>
              <dt>Compromisso</dt>
              <dd><code className="private-proof-digest">{reference.expected.commitment}</code></dd>
            </div>
            <div>
              <dt>Total público</dt>
              <dd>
                {formatPublicTotal(reference.expected.totalMicros)} Mock USDC
                <small>{formatMicros(reference.expected.totalMicros)} micros</small>
              </dd>
            </div>
            <div>
              <dt>Referência capturada</dt>
              <dd><time dateTime={reference.capturedAt}>{formatTime(reference.capturedAt)}</time></dd>
            </div>
            <div>
              <dt>Tempo de geração</dt>
              <dd>{result.proveMs} ms</dd>
            </div>
            <div>
              <dt>Tamanho da prova</dt>
              <dd>{result.proofBytes} bytes</dd>
            </div>
          </dl>
        </>
      ) : null}

      <div className="private-proof-actions">
        <button type="button" className="button primary small" onClick={onGenerate} disabled={busy}>
          {hasProof ? "Gerar nova prova" : "Gerar prova"}
        </button>
        <button type="button" className="button secondary small" onClick={onVerify} disabled={busy || !hasProof}>
          Verificar prova
        </button>
        <button type="button" className="button secondary small" onClick={onTestTamper} disabled={busy || !hasProof}>
          Testar adulteração
        </button>
      </div>

      <div className="private-proof-limits">
        <h3>O que a prova cobre</h3>
        <ul>
          <li>Retrato pontual: a captura fica disponível por 5 minutos para gerar uma prova; a prova retrata aquele instante. Gere outra após movimentações.</li>
          <li>Origem: não mostra de onde vieram os fundos nem para onde foram.</li>
          <li>Histórico: não cobre transferências anteriores ao snapshot.</li>
          <li>Solvência: confirma a consistência do snapshot do simulador, não um saldo real ou garantia de saque.</li>
        </ul>
        <p className="private-proof-note">A verificação acontece no servidor desta demonstração. Nenhuma prova é enviada a uma blockchain.</p>
      </div>
    </section>
  );
}

/** Seção da visão geral no modo simulado; a `key` por e-mail remonta e limpa o estado por conta. */
export function PrivateProofPanel() {
  const proof = usePrivateProof();
  return (
    <PrivateProofPanelView
      state={proof.state}
      onGenerate={proof.generate}
      onVerify={proof.verify}
      onTestTamper={proof.testTamper}
    />
  );
}
