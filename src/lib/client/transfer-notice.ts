import type { BridgeState, Transaction } from "../domain/contracts.ts";

/** `failed` com liquidação terminal: o domínio já liberou a reserva. */
export function refundReleased(transaction: Transaction): boolean {
  return transaction.status === "failed" && transaction.settledAt !== null;
}

/**
 * Aviso após `POST /api/transfers` derivado da operação devolvida pelo servidor, não do status HTTP.
 * `unknown` nunca promete devolução; `failed` só fala em saldo liberado quando a liquidação
 * terminal do domínio marcou `settledAt`.
 */
export function transferNotice(state: BridgeState, idempotencyKey: string): string {
  const transaction = state.transactions.find((item) => item.idempotencyKey === idempotencyKey);
  if (!transaction) return "Resposta recebida. Acompanhe o estado em Transferências.";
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
      return transaction.direction === "wallet_to_mb"
        ? "UserOperation enviada ao bundler. O saldo só muda depois da verificação na Sepolia."
        : "Transação da tesouraria enviada. O saldo só muda depois da verificação na Sepolia.";
    case "confirmed":
      return "A transferência foi confirmada e os saldos foram atualizados.";
    default:
      return state.mode === "simulated"
        ? "Transferência iniciada. O valor está reservado até a conclusão da simulação."
        : "Transferência iniciada. O valor está reservado até a conclusão.";
  }
}

/** Texto da operação mais recente na aba Transferências. */
export function currentOperationNotice(transaction: Transaction, privyMode: boolean): string {
  switch (transaction.status) {
    case "awaiting_user_signature":
      return "O valor está reservado. Assine no navegador para enviar a UserOperation pela sua smart account.";
    case "submitted":
      return transaction.direction === "wallet_to_mb"
        ? "UserOperation enviada. Aguardando bundler/Sepolia. O servidor verifica o receipt e o evento Transfer antes de alterar saldos."
        : "Transação da tesouraria enviada. Aguardando Sepolia. O servidor verifica o receipt e o evento Transfer antes de alterar saldos.";
    case "unknown":
      return privyMode
        ? "Ainda sem evidência suficiente da rede. O valor segue reservado até a conciliação."
        : "A rede ainda não respondeu. O valor segue reservado.";
    case "processing":
      return privyMode
        ? "O valor está reservado enquanto a operação é preparada na Sepolia."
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
