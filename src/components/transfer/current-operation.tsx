import type { Transaction } from "@/lib/domain/contracts";
import { Icon } from "@/components/icon";
import { formatAmount } from "@/lib/client/format";
import { currentOperationNotice } from "@/lib/client/transfer-notice";
import { StatusBadge } from "@/components/activity/status-badge";

/** Link do explorador ou, enquanto não há, o hash conhecido (modo Privy). */
function OnChainReference({ tx }: { tx: Transaction }) {
  if (tx.explorerUrl) {
    return <a className="text-link" href={tx.explorerUrl} target="_blank" rel="noreferrer">Ver no explorador <Icon name="external" size={14}/></a>;
  }
  return (
    <small>
      {tx.txHash ?? tx.hash ?? (tx.userOpHash ? `userOpHash ${tx.userOpHash.slice(0, 10)}…` : "Sepolia · ainda sem UserOperation")}
    </small>
  );
}

interface CurrentOperationProps {
  transaction: Transaction | undefined;
  privyMode: boolean;
}

/** Estado da transferência mais recente (aba "Transferências"). */
export function CurrentOperation({ transaction, privyMode }: CurrentOperationProps) {
  return (
    <section className="panel current-operation">
      <h2>Operação atual</h2>
      {transaction ? (
        <>
          <StatusBadge transaction={transaction} privy={privyMode}/>
          <strong className="current-amount">{formatAmount(transaction.amount)} <small>Mock USDC</small></strong>
          <p>{currentOperationNotice(transaction, privyMode)}</p>
          {privyMode ? <OnChainReference tx={transaction}/> : <small>Simulada · sem registro on-chain</small>}
        </>
      ) : <p>Inicie uma transferência para acompanhar seu estado.</p>}
    </section>
  );
}
