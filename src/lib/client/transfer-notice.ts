import type { BridgeState, Transaction } from "../domain/contracts.ts";

/** `failed` com liquidação terminal: o domínio já liberou a reserva. */
export function refundReleased(transaction: Transaction): boolean {
  return transaction.status === "failed" && transaction.settledAt !== null;
}

/** Evidência operacional, distinta do estado financeiro e da presença de um hash. */
export function broadcastEvidenceText(transaction: Transaction, variant: "notice" | "badge" = "notice"): string {
  const evidence = transaction.broadcastState;
  if (variant === "badge") {
    switch (evidence) {
      case "queued": return "Em fila";
      case "attempted": return "Tentativa registrada";
      case "acknowledged": return "ACK recebido";
      case "observed":
        return transaction.status === "failed"
          ? "Falha — evidência independente"
          : transaction.status === "confirmed" ? "Confirmada — evidência independente" : "Evidência independente";
      default:
        return transaction.direction === "wallet_to_mb" ? "UserOperation registrada" : "Transação da tesouraria registrada";
    }
  }
  const operation = transaction.direction === "wallet_to_mb" ? "UserOperation" : "Transação da tesouraria";
  switch (evidence) {
    case "queued":
      return `${operation} assinada em fila. Ainda não há comprovação de envio. O valor segue reservado.`;
    case "attempted":
      return `${operation}: tentativa registrada. Isso não comprova propagação ou mineração. O valor segue reservado.`;
    case "acknowledged":
      return `${operation}: ACK recebido. Isso não comprova propagação ou mineração; o valor segue reservado até a verificação independente.`;
    case "observed":
      if (transaction.status === "confirmed") {
        return "A transferência foi confirmada por verificação independente no checkpoint safe comum. Os saldos foram atualizados.";
      }
      if (transaction.status === "failed") {
        return refundReleased(transaction)
          ? "Falha atribuída confirmada por verificação independente no checkpoint safe comum. O valor reservado voltou à origem."
          : "Falha atribuída registrada por verificação independente. A reserva segue registrada para conciliação.";
      }
      return "Evidência independente registrada. Confira o estado financeiro da operação.";
    default:
      return `${operation} registrada. O registro não comprova envio ou inclusão; o saldo só muda após verificação independente na Sepolia.`;
  }
}

/**
 * Aviso após `POST /api/transfers` derivado da operação devolvida pelo servidor, não do status HTTP.
 * `unknown` nunca promete devolução; `failed` só fala em saldo liberado quando a liquidação
 * terminal do domínio marcou `settledAt`.
 */
export function transferNotice(state: BridgeState, idempotencyKey: string): string {
  const transaction = state.transactions.find((item) => item.idempotencyKey === idempotencyKey);
  if (!transaction) return "Resposta recebida. Acompanhe o estado em Transferências.";
  if (state.mode === "privy" && transaction.broadcastState) return broadcastEvidenceText(transaction);
  switch (transaction.status) {
    case "failed":
      return refundReleased(transaction)
        ? "A transferência não foi concluída. O valor reservado voltou ao saldo de origem."
        : "A transferência falhou. A reserva continua registrada para conciliação.";
    case "unknown":
      return "Ainda não há evidência suficiente da rede. O valor segue reservado até a conciliação.";
    case "awaiting_user_signature":
      return "Valor reservado. Assine no navegador para enviar a UserOperation pela sua smart account.";
    case "submitted":
      return broadcastEvidenceText(transaction);
    case "confirmed":
      return "A transferência foi confirmada e os saldos foram atualizados.";
    default:
      return state.mode === "simulated"
        ? "Transferência iniciada. O valor está reservado até a conclusão da simulação."
        : "Transferência iniciada. O valor está reservado até a conclusão; preparação ou conciliação não comprova envio.";
  }
}

/** Texto da operação mais recente na aba Transferências. */
export function currentOperationNotice(transaction: Transaction, privyMode: boolean): string {
  if (privyMode && transaction.broadcastState) return broadcastEvidenceText(transaction);
  switch (transaction.status) {
    case "awaiting_user_signature":
      return "O valor está reservado. Assine no navegador para enviar a UserOperation pela sua smart account.";
    case "submitted":
      return broadcastEvidenceText(transaction);
    case "unknown":
      return privyMode
        ? "Ainda sem evidência suficiente da rede. O valor segue reservado até a conciliação."
        : "A rede ainda não respondeu. O valor segue reservado.";
    case "processing":
      return privyMode
        ? "O valor está reservado durante a preparação ou conciliação da operação Sepolia; ainda sem comprovação de envio."
        : "O valor está reservado. A confirmação acontecerá após a janela de simulação.";
    case "confirmed":
      return "O valor chegou ao destino e os saldos foram atualizados.";
    case "failed":
      return refundReleased(transaction)
        ? "A operação não foi concluída. O valor reservado voltou à origem."
        : "A operação não foi concluída. A reserva segue registrada para conciliação.";
    default:
      return "A operação segue em observação. O valor permanece reservado.";
  }
}
