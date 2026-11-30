import { callApi } from "@/lib/client/api";
import { formatAmount } from "@/lib/client/format";

/** Contrato público do snapshot privado, apenas com os campos que podem ir ao cliente. */
export const PRIVATE_SNAPSHOT_SCHEMA = "mbwb.private.snapshot.v1" as const;
export const PRIVATE_PROOF_SCHEMA = "mbwb.private.proof.v1" as const;
export const PRIVATE_PROOF_PROTOCOL = "ultrahonk-evm-zk" as const;
export const PRIVATE_PROOF_BYTES = 8_768;
export const PRIVATE_PUBLIC_INPUT_COUNT = 81;

const HEX_16 = /^[0-9a-f]{32}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const FIELD = /^0x[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSIGNED_INTEGER = /^(?:0|[1-9]\d*)$/;

const INVALID_SNAPSHOT = "O servidor devolveu uma referência de snapshot inválida.";
const INVALID_PROOF = "O servidor devolveu uma prova inválida.";
const INVALID_VERIFICATION = "O servidor devolveu uma verificação inválida.";

export interface ExpectedSnapshot {
  readonly schema: typeof PRIVATE_SNAPSHOT_SCHEMA;
  readonly snapshotId: string;
  readonly environment: string;
  readonly totalMicros: string;
  readonly commitment: string;
}

export interface SnapshotReference {
  readonly expected: ExpectedSnapshot;
  readonly capturedAt: string;
}

export interface PrivateProof {
  readonly schema: typeof PRIVATE_PROOF_SCHEMA;
  readonly protocol: typeof PRIVATE_PROOF_PROTOCOL;
  readonly circuitDigest: string;
  readonly verificationKeyDigest: string;
  readonly publicInputs: readonly string[];
  readonly proof: string;
}

export interface PrivateProofResult {
  readonly proof: PrivateProof;
  readonly proveMs: number;
  readonly proofBytes: number;
}

export interface PrivateVerification {
  readonly valid: boolean;
  readonly checkedAt: string;
}

export type PrivateProofActivity = "capturing" | "generating" | "verifying" | "tampering";

export interface PrivateProofState {
  readonly activity: PrivateProofActivity | null;
  readonly reference: SnapshotReference | null;
  readonly result: PrivateProofResult | null;
  readonly verification: PrivateVerification | null;
  readonly tamper: PrivateVerification | null;
  readonly error: string;
}

export const initialPrivateProofState: PrivateProofState = {
  activity: null,
  reference: null,
  result: null,
  verification: null,
  tamper: null,
  error: "",
};

function invalid(message: string): never {
  throw new Error(message);
}

function record(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(message);
  return value as Record<string, unknown>;
}

function text(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0) return invalid(message);
  return value;
}

function hex(value: unknown, pattern: RegExp, message: string): string {
  const encoded = text(value, message);
  if (!pattern.test(encoded)) return invalid(message);
  return encoded;
}

function isoDate(value: unknown, message: string): string {
  const date = text(value, message);
  if (!ISO_DATE.test(date) || Number.isNaN(Date.parse(date))) return invalid(message);
  return date;
}

function decodeBase64(value: string): Uint8Array {
  if (!BASE64.test(value)) throw new Error("A prova não está em base64 válido.");
  try {
    const binary = atob(value);
    if (btoa(binary) !== value) throw new Error("NON_CANONICAL_BASE64");
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error("A prova não está em base64 válido.");
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x2000));
  }
  return btoa(binary);
}

export function parseSnapshotResponse(value: unknown): SnapshotReference {
  const data = record(value, INVALID_SNAPSHOT);
  const expected = record(data.expected, INVALID_SNAPSHOT);
  if (expected.schema !== PRIVATE_SNAPSHOT_SCHEMA) return invalid(INVALID_SNAPSHOT);
  const totalMicros = text(expected.totalMicros, INVALID_SNAPSHOT);
  if (!UNSIGNED_INTEGER.test(totalMicros) || totalMicros.length > 11) return invalid(INVALID_SNAPSHOT);
  return {
    expected: {
      schema: PRIVATE_SNAPSHOT_SCHEMA,
      snapshotId: hex(expected.snapshotId, HEX_16, INVALID_SNAPSHOT),
      environment: hex(expected.environment, HEX_32, INVALID_SNAPSHOT),
      totalMicros,
      commitment: hex(expected.commitment, HEX_32, INVALID_SNAPSHOT),
    },
    capturedAt: isoDate(data.capturedAt, INVALID_SNAPSHOT),
  };
}

function parseProof(value: unknown): PrivateProof {
  const data = record(value, INVALID_PROOF);
  if (data.schema !== PRIVATE_PROOF_SCHEMA || data.protocol !== PRIVATE_PROOF_PROTOCOL) return invalid(INVALID_PROOF);
  const publicInputs = data.publicInputs;
  if (!Array.isArray(publicInputs) || publicInputs.length !== PRIVATE_PUBLIC_INPUT_COUNT
    || !publicInputs.every((item) => typeof item === "string" && FIELD.test(item))) return invalid(INVALID_PROOF);
  const proof = text(data.proof, INVALID_PROOF);
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(proof);
  } catch {
    return invalid(INVALID_PROOF);
  }
  if (bytes.length !== PRIVATE_PROOF_BYTES) return invalid(INVALID_PROOF);
  return {
    schema: PRIVATE_PROOF_SCHEMA,
    protocol: PRIVATE_PROOF_PROTOCOL,
    circuitDigest: hex(data.circuitDigest, HEX_32, INVALID_PROOF),
    verificationKeyDigest: hex(data.verificationKeyDigest, HEX_32, INVALID_PROOF),
    publicInputs: [...publicInputs],
    proof,
  };
}

export function parseProofResponse(value: unknown): PrivateProofResult {
  const data = record(value, INVALID_PROOF);
  const proveMs = data.proveMs;
  if (typeof proveMs !== "number" || !Number.isFinite(proveMs) || proveMs < 0) return invalid(INVALID_PROOF);
  if (data.proofBytes !== PRIVATE_PROOF_BYTES) return invalid(INVALID_PROOF);
  return { proof: parseProof(data.proof), proveMs, proofBytes: PRIVATE_PROOF_BYTES };
}

export function parseVerificationResponse(value: unknown): PrivateVerification {
  const data = record(value, INVALID_VERIFICATION);
  if (typeof data.valid !== "boolean") return invalid(INVALID_VERIFICATION);
  return { valid: data.valid, checkedAt: isoDate(data.checkedAt, INVALID_VERIFICATION) };
}

/** Altera um único byte e devolve outra string base64, sem tocar na prova original. */
export function tamperProofBase64(proof: string): string {
  const bytes = decodeBase64(proof);
  if (bytes.length === 0) throw new Error("A prova não tem bytes para adulterar.");
  const tampered = new Uint8Array(bytes);
  tampered[0] ^= 0x01;
  return encodeBase64(tampered);
}

export interface PrivateProofApi {
  snapshot(signal?: AbortSignal): Promise<unknown>;
  prove(snapshotId: string, signal?: AbortSignal): Promise<unknown>;
  verify(proof: PrivateProof, expected: ExpectedSnapshot, signal?: AbortSignal): Promise<unknown>;
}

/** Cliente HTTP do contrato autenticado; nenhuma prova é produzida no browser. */
export function createPrivateProofApi(): PrivateProofApi {
  return {
    snapshot: (signal) => callApi("/api/security/snapshot", { method: "POST", body: "{}", signal }),
    prove: (snapshotId, signal) => callApi("/api/security/snapshot/prove", {
      method: "POST",
      body: JSON.stringify({ snapshotId }),
      signal,
    }),
    verify: (proof, expected, signal) => callApi("/api/security/snapshot/verify", {
      method: "POST",
      body: JSON.stringify({ proof, expected }),
      signal,
    }),
  };
}

export interface PrivateProofGeneration {
  readonly reference: SnapshotReference;
  readonly result: PrivateProofResult;
}

/**
 * Captura a referência pública primeiro, entrega-a ao chamador e só então pede a prova.
 * O callback roda antes da segunda requisição, para a interface guardar o snapshot em memória.
 */
export async function generatePrivateProof(
  api: PrivateProofApi,
  signal?: AbortSignal,
  onReference?: (reference: SnapshotReference) => void,
): Promise<PrivateProofGeneration> {
  const reference = parseSnapshotResponse(await api.snapshot(signal));
  onReference?.(reference);
  const result = parseProofResponse(await api.prove(reference.expected.snapshotId, signal));
  return { reference, result };
}

export function verifyPrivateProof(
  api: PrivateProofApi,
  reference: SnapshotReference,
  result: PrivateProofResult,
  signal?: AbortSignal,
): Promise<PrivateVerification> {
  return api.verify(result.proof, reference.expected, signal).then(parseVerificationResponse);
}

export interface TamperCheck {
  readonly tamperedProof: string;
  readonly verification: PrivateVerification;
}

/** Usa o mesmo endpoint de verificação e a mesma referência, com um byte alterado. */
export async function testTamperedPrivateProof(
  api: PrivateProofApi,
  reference: SnapshotReference,
  result: PrivateProofResult,
  signal?: AbortSignal,
): Promise<TamperCheck> {
  const tamperedProof = tamperProofBase64(result.proof.proof);
  const verification = parseVerificationResponse(
    await api.verify({ ...result.proof, proof: tamperedProof }, reference.expected, signal),
  );
  return { tamperedProof, verification };
}

/** Micros para o total público em Mock USDC, com duas casas. */
export function formatPublicTotal(totalMicros: string): string {
  if (!UNSIGNED_INTEGER.test(totalMicros)) return totalMicros;
  const cents = BigInt(totalMicros) / 10_000n;
  return formatAmount(`${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`);
}

export function formatMicros(totalMicros: string): string {
  if (!UNSIGNED_INTEGER.test(totalMicros)) return totalMicros;
  return totalMicros.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}
