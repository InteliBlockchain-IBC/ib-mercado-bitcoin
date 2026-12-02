import { DatabaseSync } from "node:sqlite";
import { BridgeError, formatCents, MICROS_PER_CENT } from "./money.ts";
import { createPrivateSnapshot, type PrivateSnapshot } from "./private-snapshot.ts";

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCE_ERROR = "Não foi possível ler o ledger de demonstração indicado.";

function accountState(row: Record<string, unknown>) {
  const integer = (name: string): bigint => {
    const value = row[name];
    if (typeof value !== "bigint" || value < 0n) {
      throw new BridgeError("INVALID_PRIVATE_SNAPSHOT", "O ledger contém valores incompatíveis com esta demonstração.");
    }
    return value;
  };
  const available = [integer("custodial_cents"), integer("wallet_cents")];
  const reserved = [integer("custodial_reserved"), integer("wallet_reserved")];
  const remainders = [integer("custodial_remainder"), integer("wallet_remainder")];
  const current = [...available, ...reserved].reduce((sum, value) => sum + value, 0n) * MICROS_PER_CENT
    + remainders[0] + remainders[1];
  const initial = integer("initial_micros");
  return {
    user: { id: row.id }, mode: "simulated",
    network: { chainId: row.connected_chain === 11155111n ? 11155111 : null },
    balances: {
      custodialAvailable: formatCents(available[0]), custodialReserved: formatCents(reserved[0]),
      walletAvailable: formatCents(available[1]), walletReserved: formatCents(reserved[1]),
      custodialRemainderMicros: remainders[0].toString(), walletRemainderMicros: remainders[1].toString(),
    },
    reconciliation: {
      balanced: current === initial, initialMicros: initial.toString(), currentMicros: current.toString(),
      differenceMicros: (current - initial).toString(),
    },
  };
}

/** Não instancia Ledger: exportar uma prova nunca migra, cria contas ou inicia observadores. */
export function captureLedgerSnapshot(path: string, accountId: string): PrivateSnapshot {
  if (typeof path !== "string" || !path || path === ":memory:" || !ACCOUNT_ID.test(accountId)) {
    throw new BridgeError("INVALID_SNAPSHOT_TARGET", "Informe um banco existente e o identificador exato da conta de demonstração.");
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("BEGIN");
    const mode = db.prepare("SELECT mode FROM ledger_mode WHERE id = 1").get();
    if (mode?.mode !== "simulated") {
      throw new BridgeError("SNAPSHOT_SIMULATED_ONLY", "A prova desta versão aceita apenas o ledger simulado.");
    }
    const query = db.prepare(`SELECT id, connected_chain, custodial_cents, wallet_cents,
      custodial_reserved, wallet_reserved, custodial_remainder, wallet_remainder, initial_micros
      FROM accounts WHERE id = ?`);
    query.setReadBigInts(true);
    const row = query.get(accountId);
    if (!row) throw new BridgeError("SNAPSHOT_ACCOUNT_NOT_FOUND", "A conta indicada não existe nesse ledger.");
    const snapshot = createPrivateSnapshot(accountState(row));
    db.exec("COMMIT");
    return snapshot;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("SNAPSHOT_SOURCE_UNAVAILABLE", SOURCE_ERROR);
  } finally {
    db?.close();
  }
}
