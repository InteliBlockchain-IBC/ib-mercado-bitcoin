import { createHash, randomBytes } from "node:crypto";
import { BridgeError, MICROS_PER_CENT } from "./money.ts";

export const SNAPSHOT_SCHEMA = "mbwb.private.snapshot.v1";
export const SNAPSHOT_TOTAL_MICROS = "10000000000";
const MAX_BUCKET_CENTS = 1_000_000n;
const PUBLIC_KEYS = ["schema", "snapshotId", "environment", "totalMicros", "commitment"] as const;
const ENVIRONMENT = createHash("sha256")
  .update(JSON.stringify(["mbwb", "simulated", "11155111", "MockUSDC", "6"]))
  .digest("hex");

export interface ExpectedSnapshot {
  readonly schema: typeof SNAPSHOT_SCHEMA;
  readonly snapshotId: string;
  readonly environment: string;
  readonly totalMicros: string;
  readonly commitment: string;
}

export interface PrivateSnapshot extends ExpectedSnapshot {
  readonly witness: {
    readonly buckets: readonly [string, string, string, string];
    readonly remainders: readonly [string, string];
    readonly salt: string;
  };
}

type SnapshotEntropy = { readonly snapshotId?: string; readonly salt?: string };

function invalid(): never {
  throw new BridgeError("INVALID_PRIVATE_SNAPSHOT", "O snapshot não corresponde ao formato e às regras contábeis desta demonstração.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = record(value);
  const actual = Object.keys(object);
  if (actual.length !== keys.length || !keys.every((key) => Object.hasOwn(object, key))) return invalid();
  return object;
}

function hex(value: unknown, bytes: number): string {
  if (typeof value !== "string" || value.length !== bytes * 2 || !/^[0-9a-f]+$/.test(value)) return invalid();
  return value;
}

function integer(value: unknown, maximum: bigint): string {
  if (typeof value !== "string" || value.length > 11 || !/^(0|[1-9]\d*)$/.test(value)) return invalid();
  if (BigInt(value) > maximum) return invalid();
  return value;
}

function cents(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,4})\.\d{2}$/.test(value)) return invalid();
  const [whole, fraction] = value.split(".");
  const amount = BigInt(whole) * 100n + BigInt(fraction);
  if (amount > MAX_BUCKET_CENTS) return invalid();
  return amount.toString();
}

function conserved(buckets: readonly string[], remainders: readonly string[], total: string): void {
  const sum = buckets.reduce((value, item) => value + BigInt(item), 0n) * MICROS_PER_CENT
    + BigInt(remainders[0]) + BigInt(remainders[1]);
  if (sum !== BigInt(total)) invalid();
}

export function parseExpectedSnapshot(value: unknown): ExpectedSnapshot {
  const data = exactKeys(value, PUBLIC_KEYS);
  if (data.schema !== SNAPSHOT_SCHEMA || data.totalMicros !== SNAPSHOT_TOTAL_MICROS) return invalid();
  return {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: hex(data.snapshotId, 16),
    environment: hex(data.environment, 32),
    totalMicros: SNAPSHOT_TOTAL_MICROS,
    commitment: hex(data.commitment, 32),
  };
}

function encodeValidated(snapshot: PrivateSnapshot): Buffer {
  const uint64 = (value: string) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(value));
    return bytes;
  };
  return Buffer.concat([
    Buffer.from(SNAPSHOT_SCHEMA, "ascii"),
    Buffer.from(snapshot.snapshotId, "hex"),
    Buffer.from(snapshot.environment, "hex"),
    uint64(snapshot.totalMicros),
    ...snapshot.witness.buckets.map(uint64),
    ...snapshot.witness.remainders.map((value) => uint64(value).subarray(6)),
    Buffer.from(snapshot.witness.salt, "hex"),
  ]);
}

function commitmentOf(snapshot: PrivateSnapshot): string {
  return createHash("sha256").update(encodeValidated(snapshot)).digest("hex");
}

export function publicSnapshot(snapshot: PrivateSnapshot): ExpectedSnapshot {
  return parseExpectedSnapshot({
    schema: snapshot.schema,
    snapshotId: snapshot.snapshotId,
    environment: snapshot.environment,
    totalMicros: snapshot.totalMicros,
    commitment: snapshot.commitment,
  });
}

export function parsePrivateSnapshot(value: unknown): PrivateSnapshot {
  const data = exactKeys(value, [...PUBLIC_KEYS, "witness"]);
  const expected = parseExpectedSnapshot({
    schema: data.schema, snapshotId: data.snapshotId, environment: data.environment,
    totalMicros: data.totalMicros, commitment: data.commitment,
  });
  const witness = exactKeys(data.witness, ["buckets", "remainders", "salt"]);
  if (!Array.isArray(witness.buckets) || witness.buckets.length !== 4
    || !Array.isArray(witness.remainders) || witness.remainders.length !== 2) return invalid();
  const buckets = witness.buckets.map((value) => integer(value, MAX_BUCKET_CENTS)) as [string, string, string, string];
  const remainders = witness.remainders.map((value) => integer(value, 9_999n)) as [string, string];
  conserved(buckets, remainders, expected.totalMicros);
  const snapshot = { ...expected, witness: { buckets, remainders, salt: hex(witness.salt, 32) } };
  if (commitmentOf(snapshot) !== snapshot.commitment) return invalid();
  return snapshot;
}

export function createPrivateSnapshot(value: unknown, entropy: SnapshotEntropy = {}): PrivateSnapshot {
  const state = record(value);
  const network = record(state.network);
  const balances = record(state.balances);
  const reconciliation = record(state.reconciliation);
  if (!state.user || state.mode !== "simulated" || network.chainId !== 11155111
    || reconciliation.balanced !== true || reconciliation.initialMicros !== SNAPSHOT_TOTAL_MICROS
    || reconciliation.currentMicros !== SNAPSHOT_TOTAL_MICROS || reconciliation.differenceMicros !== "0") return invalid();
  const buckets = [cents(balances.custodialAvailable), cents(balances.custodialReserved),
    cents(balances.walletAvailable), cents(balances.walletReserved)] as const;
  const remainders = [integer(balances.custodialRemainderMicros, 9_999n), integer(balances.walletRemainderMicros, 9_999n)] as const;
  conserved(buckets, remainders, SNAPSHOT_TOTAL_MICROS);
  const snapshot: PrivateSnapshot = {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: hex(entropy.snapshotId ?? randomBytes(16).toString("hex"), 16),
    environment: ENVIRONMENT,
    totalMicros: SNAPSHOT_TOTAL_MICROS,
    commitment: "0".repeat(64),
    witness: { buckets, remainders, salt: hex(entropy.salt ?? randomBytes(32).toString("hex"), 32) },
  };
  return { ...snapshot, commitment: commitmentOf(snapshot) };
}

export function encodeSnapshot(value: PrivateSnapshot): Buffer {
  return encodeValidated(parsePrivateSnapshot(value));
}

export function snapshotCommitment(value: PrivateSnapshot): string {
  return commitmentOf(parsePrivateSnapshot(value));
}

export function toNoirInputs(value: PrivateSnapshot) {
  const snapshot = parsePrivateSnapshot(value);
  const bytes = (value: string) => [...Buffer.from(value, "hex")].map(String);
  return {
    snapshot_id: bytes(snapshot.snapshotId),
    environment: bytes(snapshot.environment),
    total_micros: snapshot.totalMicros,
    commitment: bytes(snapshot.commitment),
    buckets: [...snapshot.witness.buckets],
    remainders: [...snapshot.witness.remainders],
    salt: bytes(snapshot.witness.salt),
  };
}

export function expectedPublicInputs(value: ExpectedSnapshot): string[] {
  const snapshot = parseExpectedSnapshot(value);
  const field = (value: bigint | number) => `0x${BigInt(value).toString(16).padStart(64, "0")}`;
  return [
    ...[...Buffer.from(snapshot.snapshotId, "hex")].map(field),
    ...[...Buffer.from(snapshot.environment, "hex")].map(field),
    field(BigInt(snapshot.totalMicros)),
    ...[...Buffer.from(snapshot.commitment, "hex")].map(field),
  ];
}
