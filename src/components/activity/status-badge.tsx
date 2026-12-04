import type { Transaction } from "@/lib/domain/contracts";
import { Icon } from "@/components/icon";
import { broadcastEvidenceText } from "@/lib/client/transfer-notice";

export const statusLabels: Record<string, string> = {
  processing: "Processando",
  awaiting_user_signature: "Aguardando assinatura",
  submitted: "Registrada — aguardando evidência",
  unknown: "Indeterminada",
  confirmed: "Confirmada",
  failed: "Falhou",
};

interface StatusBadgeProps {
  transaction: Transaction;
  privy?: boolean;
}

export function StatusBadge({ transaction, privy = false }: StatusBadgeProps) {
  const label = privy && (transaction.broadcastState || transaction.status === "submitted")
    ? broadcastEvidenceText(transaction, "badge")
    : !privy && transaction.status === "unknown"
      ? "Aguardando rede"
      : privy && transaction.status === "processing"
        ? "Preparando/conciliando"
        : statusLabels[transaction.status] ?? transaction.status;
  const tone = transaction.status === "confirmed" || transaction.status === "failed" ? transaction.status : "processing";
  const icon = transaction.status === "confirmed" ? "check" : transaction.status === "failed" ? "close" : "clock";
  return (
    <span className={`status status-${tone}`}>
      <Icon name={icon} size={13}/>{label}
    </span>
  );
}
