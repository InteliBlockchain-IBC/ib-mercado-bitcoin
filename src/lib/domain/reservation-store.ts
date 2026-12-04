import { createHash, createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ProviderMode } from "./contracts.ts";
import { BridgeError } from "./money.ts";
import { RESERVATION_CERTIFICATE_MAX_BYTES, createReservationCapture, parseReservationCapture, sameReservationAttestation, verifyReservationAttestation, type ReservationCapture, type ReservationContext, type ReservationState } from "./reservation-certificate.ts";
import { reservationKeyId, type ReservationKeys } from "../server/reservation-key.ts";

export const RESERVATION_EVIDENCE_COLUMNS = "transfer_id TEXT PRIMARY KEY REFERENCES transfers(id) ON DELETE CASCADE, capture TEXT NOT NULL, certificate TEXT";

const CAPTURE_MAX_BYTES = 16384;

type Row = Record<string, string | bigint | null>;
export interface EvidenceSnapshot { capture: ReservationCapture; certificate: string | null; digest: string }
const unavailable = () => new BridgeError("RESERVATION_ISSUER_UNAVAILABLE", "O emissor do comprovante está indisponível.", 503);
const changed = () => new BridgeError("RESERVATION_CHANGED", "A captura da reserva foi alterada ou está indisponível.", 409);
function statement(db: DatabaseSync, sql: string) { const s = db.prepare(sql); s.setReadBigInts(true); return s; }
function tables(db: DatabaseSync): number { return Number(statement(db, "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('reservation_issuer','reservation_evidence')").get()!.n); }
function trustedBinding(db: DatabaseSync, mode: ProviderMode, keyId: string): {ledgerId:string;keyId:string} {
  try {
    if (tables(db) !== 2) throw unavailable();
    const row = db.prepare("SELECT * FROM reservation_issuer WHERE id=1").get();
    if (!row || row.mode !== mode || row.key_id !== keyId ||
      typeof row.public_key !== "string" || !/^-----BEGIN PUBLIC KEY-----\r?\n/.test(row.public_key) ||
      typeof row.ledger_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.ledger_id) ||
      reservationKeyId(createPublicKey(String(row.public_key))) !== keyId) throw unavailable();
    return {ledgerId:row.ledger_id,keyId};
  } catch { throw unavailable(); }
}
export function bindReservationIssuer(db: DatabaseSync, publicKey: KeyObject, mode: ProviderMode): { ledgerId: string; keyId: string } {
  if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" || !["simulated", "privy"].includes(mode)) throw unavailable();
  db.exec("BEGIN IMMEDIATE");
  try {
    const count = tables(db);
    if (count !== 0 && count !== 2) throw unavailable();
    const modeTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_mode'").get();
    const savedMode = modeTable ? db.prepare("SELECT mode FROM ledger_mode WHERE id=1").get() : undefined;
    if (savedMode && savedMode.mode !== mode) throw unavailable();
    if (!savedMode) {
      const accountColumns = db.prepare("PRAGMA table_info(accounts)").all();
      const transferColumns = db.prepare("PRAGMA table_info(transfers)").all();
      const owners = accountColumns.some(column => column.name === "owner_address") && db.prepare("SELECT 1 FROM accounts WHERE owner_address IS NOT NULL LIMIT 1").get();
      const hasUnits = transferColumns.some(column => column.name === "amount_units");
      const real = owners || (hasUnits && db.prepare("SELECT 1 FROM transfers WHERE amount_units IS NOT NULL LIMIT 1").get());
      const simulated = transferColumns.length > 0 && db.prepare(`SELECT 1 FROM transfers ${hasUnits ? "WHERE amount_units IS NULL" : ""} LIMIT 1`).get();
      if ((real && simulated) || (real && mode !== "privy") || (simulated && mode !== "simulated")) throw unavailable();
      db.exec("CREATE TABLE IF NOT EXISTS ledger_mode (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL)");
      db.prepare("INSERT INTO ledger_mode(id,mode) VALUES (1,?)").run(mode);
    }
    const keyId = reservationKeyId(publicKey), spki = publicKey.export({type:"spki",format:"pem"}).toString();
    if (count === 2) {
      const binding = trustedBinding(db,mode,keyId);
      db.exec("COMMIT");
      return binding;
    }
    const ledgerId = randomUUID();
    db.exec(`CREATE TABLE reservation_issuer (id INTEGER PRIMARY KEY CHECK(id=1), ledger_id TEXT NOT NULL, key_id TEXT NOT NULL, public_key TEXT NOT NULL, mode TEXT NOT NULL);
      CREATE TABLE reservation_evidence (${RESERVATION_EVIDENCE_COLUMNS});`);
    db.prepare("INSERT INTO reservation_issuer VALUES (1,?,?,?,?)").run(ledgerId,keyId,spki,mode);
    db.exec("COMMIT"); return {ledgerId,keyId};
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function reservationState(row: Row): ReservationState {
  return { buckets: [String(row.custodial_cents),String(row.custodial_reserved),String(row.wallet_cents),String(row.wallet_reserved)], remainders:[String(row.custodial_remainder),String(row.wallet_remainder)] };
}
export class ReservationEvidenceStore {
  private readonly db: DatabaseSync;
  private readonly keys: ReservationKeys;
  private readonly mode: ProviderMode;
  constructor(db: DatabaseSync, keys: ReservationKeys, mode: ProviderMode) {
    this.db = db;
    this.keys = keys;
    this.mode = mode;
  }
  private binding(): {ledgerId:string;keyId:string} {
    try {
      if (!this.keys.publicKey || this.keys.publicKey.type !== "public" || this.keys.publicKey.asymmetricKeyType !== "ed25519" || !this.keys.keyId || reservationKeyId(this.keys.publicKey) !== this.keys.keyId || tables(this.db) !== 2) throw unavailable();
      return trustedBinding(this.db,this.mode,this.keys.keyId);
    } catch { throw unavailable(); }
  }
  get verificationKey(): KeyObject { this.binding(); return this.keys.publicKey!; }
  assertCanCapture(): void { this.binding(); if (!this.keys.sign) throw unavailable(); }
  capture(context: ReservationContext, before: ReservationState, after: ReservationState): ReservationCapture {
    this.assertCanCapture();
    if (context[1] !== this.binding().ledgerId) throw changed();
    try {
      const capture = createReservationCapture(context,before,after,bytes => {
        try { return this.keys.sign!(bytes); } catch { throw unavailable(); }
      });
      if (!verifyReservationAttestation(capture,this.verificationKey)) throw unavailable();
      return capture;
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw changed();
    }
  }
  get ledgerId(): string { return this.binding().ledgerId; }
  insert(capture: ReservationCapture): void { this.db.prepare("INSERT INTO reservation_evidence(transfer_id,capture) VALUES (?,?)").run(capture.context[3],JSON.stringify(capture)); }
  read(accountId: string, transferId: string): EvidenceSnapshot | null {
    return this.readAuthenticated(accountId, transferId, false);
  }
  /** Migração aceita apenas a rota histórica assinada pelo emissor confiado. */
  recoverToken(accountId: string, transferId: string): string | null {
    return this.readAuthenticated(accountId, transferId, true)?.capture.context[7] ?? null;
  }
  private readAuthenticated(accountId: string, transferId: string, recoveringToken: boolean): EvidenceSnapshot | null {
    const row = statement(this.db,"SELECT * FROM transfers WHERE id=? AND account_id=?").get(transferId,accountId) as Row | undefined;
    if (!row) throw new BridgeError("TRANSFER_NOT_FOUND","Transferência não encontrada.",404);
    const binding = this.binding();
    const evidence = this.db.prepare("SELECT capture,certificate FROM reservation_evidence WHERE transfer_id=?").get(transferId);
    if (!evidence) return null;
    try {
      if (typeof evidence.capture !== "string" || Buffer.byteLength(evidence.capture) > CAPTURE_MAX_BYTES || (evidence.certificate !== null && (typeof evidence.certificate !== "string" || Buffer.byteLength(evidence.certificate) > RESERVATION_CERTIFICATE_MAX_BYTES))) throw changed();
      const capture = parseReservationCapture(JSON.parse(String(evidence.capture))), c = capture.context;
      const matches = c[1] === binding.ledgerId && c[2] === accountId && c[3] === transferId && c[4] === this.mode &&
        c[6] === String(row.wallet_address).toLowerCase() && c[10] === String(row.amount_cents) &&
        c[11] === (BigInt(row.amount_cents!)*10000n).toString() &&
        row.direction === (c[12] === 0 ? "mb_to_wallet" : "wallet_to_mb") && c[13] === String(row.created_at) &&
        c[8] === (row.from_address === null ? null : String(row.from_address).toLowerCase()) &&
        c[9] === (row.to_address === null ? null : String(row.to_address).toLowerCase()) &&
        (recoveringToken && row.token_address === null || c[7] === (row.token_address === null ? null : String(row.token_address).toLowerCase())) &&
        (this.mode !== "privy" || c[11] === String(row.amount_units));
      // Token belongs to the signed historical route, not today's provider configuration.
      if (!matches || !verifyReservationAttestation(capture,this.verificationKey)) throw changed();
      const certificate = evidence.certificate === null ? null : String(evidence.certificate);
      return {capture,certificate,digest:createHash("sha256").update(JSON.stringify([String(evidence.capture),certificate])).digest("hex")};
    } catch (error) { if (error instanceof BridgeError) throw error; throw changed(); }
  }
  private guarded(accountId: string, id: string, previous: EvidenceSnapshot, checkSession: () => void, publish?: (current: EvidenceSnapshot) => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      checkSession();
      const current = this.read(accountId,id);
      if (!current || current.digest !== previous.digest) throw changed();
      publish?.(current);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  checkVerified(accountId: string, id: string, previous: EvidenceSnapshot, checkSession: () => void): void {
    this.guarded(accountId,id,previous,checkSession);
  }
  commitVerified(accountId: string, id: string, previous: EvidenceSnapshot, certificate: string, checkSession: () => void): void {
    this.guarded(accountId,id,previous,checkSession,current => {
      if (Buffer.byteLength(certificate) > RESERVATION_CERTIFICATE_MAX_BYTES) throw changed();
      let parsed: unknown;
      try { parsed = JSON.parse(certificate); } catch { throw changed(); }
      if (!verifyReservationAttestation(parsed,this.verificationKey) || !sameReservationAttestation(parsed,current.capture)) throw changed();
      const result = this.db.prepare("UPDATE reservation_evidence SET certificate=? WHERE transfer_id=? AND capture=? AND certificate IS ?").run(certificate,id,JSON.stringify(current.capture),current.certificate);
      if (Number(result.changes) !== 1) throw changed();
    });
  }
}
