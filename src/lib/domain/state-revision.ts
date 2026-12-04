import type { DatabaseSync } from "node:sqlite";
import { BridgeError } from "./money.ts";

/** Overflow or a non-integer revision must abort the same transaction as the state mutation. */
export const STATE_REVISION_COLUMN = "state_revision INTEGER NOT NULL DEFAULT 0 "
  + "CHECK(typeof(state_revision) = 'integer' AND state_revision BETWEEN 0 AND 9223372036854775807)";

const ACCOUNT_STATE_COLUMNS = [
  "email", "wallet_address", "owner_address", "connected_chain", "custodial_cents",
  "custodial_remainder", "wallet_cents", "wallet_remainder", "custodial_reserved",
  "wallet_reserved", "initial_micros",
] as const;

// Includes inputs used to derive signatureRequest; private broadcast/recovery bookkeeping is excluded.
const PUBLIC_TRANSFER_COLUMNS: Readonly<Record<string, true>> = {
  id: true, account_id: true, direction: true, amount_cents: true, status: true,
  outcome: true, simulation_id: true, hash: true, broadcast_state: true, tx_hash: true,
  user_op_hash: true, from_address: true, to_address: true, amount_units: true,
  token_address: true, wallet_address: true, created_at: true, settles_at: true,
  submitted_at: true, settled_at: true, idempotency_key: true, failure_reason: true,
};
const TRIGGER_NAMES = ["accounts_state_revision_update", "transfers_state_revision_insert",
  "transfers_state_revision_update", "transfers_state_revision_delete"] as const;

type DigestRow = Record<string, string | bigint | null>;
function canonical(row: DigestRow, columns: readonly string[]): string {
  return JSON.stringify(columns.map((column) => row[column] === null ? null : String(row[column])));
}

/** Compare public persisted state across migration repairs, without losing SQLite integer precision. */
export function captureStateDigest(db: DatabaseSync, transferColumns: readonly string[]): ReadonlyMap<string, string> {
  const accountColumns = ["id", ...ACCOUNT_STATE_COLUMNS];
  const columns = transferColumns.filter((column) => column !== "account_id" && PUBLIC_TRANSFER_COLUMNS[column] === true);
  const accounts = db.prepare(`SELECT ${accountColumns.join(", ")} FROM accounts ORDER BY id`);
  accounts.setReadBigInts(true);
  const transfers = db.prepare(`SELECT account_id, ${columns.join(", ")} FROM transfers
    ORDER BY account_id, created_at DESC, rowid DESC`);
  transfers.setReadBigInts(true);
  const digests = new Map<string, string>();
  for (const row of accounts.all() as DigestRow[]) digests.set(String(row.id), canonical(row, accountColumns));
  for (const row of transfers.all() as DigestRow[]) {
    const accountId = String(row.account_id);
    const previous = digests.get(accountId);
    if (previous !== undefined) digests.set(accountId, `${previous}\n${canonical(row, columns)}`);
  }
  return digests;
}

/** Drop before schema reconstruction; install again after the migration has recorded its public delta. */
export function dropStateRevisionTriggers(db: DatabaseSync): void {
  db.exec(TRIGGER_NAMES.map((name) => `DROP TRIGGER IF EXISTS ${name};`).join("\n"));
}

export function installStateRevisionTriggers(db: DatabaseSync, transferColumns: readonly string[]): void {
  const publicTransfers = transferColumns.filter((column) => PUBLIC_TRANSFER_COLUMNS[column] === true);
  const accountChanged = ACCOUNT_STATE_COLUMNS.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
  const transferChanged = publicTransfers.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
  db.exec(`
    CREATE TRIGGER accounts_state_revision_update AFTER UPDATE OF ${ACCOUNT_STATE_COLUMNS.join(", ")} ON accounts
    WHEN ${accountChanged}
    BEGIN UPDATE accounts SET state_revision = state_revision + 1 WHERE id = NEW.id; END;
    CREATE TRIGGER transfers_state_revision_insert AFTER INSERT ON transfers
    BEGIN UPDATE accounts SET state_revision = state_revision + 1 WHERE id = NEW.account_id; END;
    CREATE TRIGGER transfers_state_revision_update AFTER UPDATE OF ${publicTransfers.join(", ")} ON transfers
    WHEN ${transferChanged}
    BEGIN UPDATE accounts SET state_revision = state_revision + 1 WHERE id IN (OLD.account_id, NEW.account_id); END;
    CREATE TRIGGER transfers_state_revision_delete AFTER DELETE ON transfers
    BEGIN UPDATE accounts SET state_revision = state_revision + 1 WHERE id = OLD.account_id; END;
  `);
}

/** Only a nonnegative persisted integer can be published as a revision. */
export function stateRevision(value: unknown): string {
  if (typeof value === "bigint" && value >= 0n && value <= 9223372036854775807n) return value.toString();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value.toString();
  throw new BridgeError("INVALID_STATE_REVISION", "A revisão persistida do estado é inválida.", 500);
}
