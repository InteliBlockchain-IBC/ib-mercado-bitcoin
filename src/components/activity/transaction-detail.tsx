import type { ReactNode } from "react";
import type { Transaction } from "@/lib/domain/contracts";
import { Icon } from "@/components/icon";
import { ReservationProofPanel } from "@/components/security/reservation-proof-panel";
import { currentOperationNotice, refundReleased } from "@/lib/client/transfer-notice";

interface TransactionDetailProps {
  tx: Transaction;
  privy: boolean;
  action?: ReactNode;
  /** Identidade/geração da sessão; ausente desabilita o painel do comprovante. */
  reservationSessionKey?: string | null;
}

/** Detalhes expandidos de uma operação: identificadores, hashes, notas de estado e link do explorador. */
export function TransactionDetail({ tx, privy, action, reservationSessionKey }: TransactionDetailProps) {
  const lifecycleNotice = privy && ((tx.status !== "confirmed" && tx.status !== "failed") || tx.broadcastState === "observed")
    ? currentOperationNotice(tx, true) : null;
  const showsRefundNote = !lifecycleNotice && refundReleased(tx) && !/O valor reservado foi devolvido/i.test(tx.failureReason ?? "");
  return (
    <div className="transaction-detail">
      <dl>
        <div><dt>Identificador local</dt><dd>{tx.simulationId}</dd></div>
        <div><dt>Idempotência</dt><dd>{tx.idempotencyKey}</dd></div>
        {privy && tx.direction === "wallet_to_mb" ? (
          <div><dt>UserOperation (userOpHash)</dt><dd>{tx.userOpHash ?? "Ainda sem hash registrado"}</dd></div>
        ) : null}
        <div>
          <dt>Hash da transação (não é confirmação)</dt>
          <dd>{tx.txHash ?? tx.hash ?? (privy ? "Sem hash público de transação" : "Simulada · sem registro on-chain")}</dd>
        </div>
      </dl>
      {tx.failureReason ? <p className="detail-failure">{tx.failureReason}</p> : null}
      {showsRefundNote ? <p className="detail-note">O valor reservado voltou ao saldo de origem.</p> : null}
      {lifecycleNotice ? <p className="detail-note">{lifecycleNotice}</p> : null}
      {action}
      {reservationSessionKey ? (
        <ReservationProofPanel operationId={tx.id} sessionKey={reservationSessionKey}/>
      ) : null}
      {tx.explorerUrl ? (
        <a className="text-link" href={tx.explorerUrl} target="_blank" rel="noreferrer">Ver no explorador <Icon name="external" size={14}/></a>
      ) : (
        <p className="detail-note">
          {privy
            ? "O link depende de um hash público de transação; sua presença não comprova liquidação."
            : "A simulação não possui transação consultável em explorador."}
        </p>
      )}
    </div>
  );
}
