import { createHash, randomBytes, verify, type KeyObject } from "node:crypto";
import type { ProofTrust, ReservationAttestation, ReservationCapture, ReservationCertificate, ReservationContext, ReservationExpected, ReservationSigner, ReservationState } from "./reservation-types.ts";
export type * from "./reservation-types.ts";
export const RESERVATION_CERTIFICATE_MAX_BYTES = 57344;
const MAX = 9223372036854775807n;
const ATTESTATION_KEYS = ["context", "beforeCommitment", "afterCommitment", "keyId", "signature"];
const CERTIFICATE_KEYS = ["schema", "protocol", ...ATTESTATION_KEYS, "proof"];
const EXPECTED_KEYS = ["ledgerId", "accountId", "operationId", "mode", "amountMicros", "direction"];
function invalid(): never { throw new Error("Invalid reservation certificate or capture"); }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const data = value as Record<string, unknown>;
  if (Object.keys(data).length !== keys.length || !keys.every(key => Object.hasOwn(data, key))) return invalid();
  return data;
}
function hex(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return invalid();
  return value;
}
function decimal(value: unknown, max = MAX, positive = false): string {
  if (typeof value !== "string" || value.length > 19 || !/^(0|[1-9][0-9]*)$/.test(value)) return invalid();
  if (BigInt(value) > max || (positive && BigInt(value) === 0n)) return invalid();
  return value;
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) return invalid();
  return value;
}
function mode(value: unknown): "simulated" | "privy" { return value === "simulated" || value === "privy" ? value : invalid(); }
function direction(value: unknown): 0 | 1 { return value === 0 || value === 1 ? value : invalid(); }
function address(value: unknown): string {
  return typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value) ? value : invalid();
}
function hash(bytes: Uint8Array | string): string { return createHash("sha256").update(bytes).digest("hex"); }
function base64(value: unknown, length: number): string {
  if (typeof value !== "string" || value.length !== Math.ceil(length / 3) * 4) return invalid();
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== length || decoded.toString("base64") !== value) return invalid();
  return value;
}
export function parseReservationContext(value: unknown): ReservationContext {
  if (!Array.isArray(value) || value.length !== 15 || value[0] !== "mbwb.reservation.context.v1" || value[5] !== "11155111") return invalid();
  const parsedMode = mode(value[4]);
  const route = [7, 8, 9].map(i => parsedMode === "simulated" ? (value[i] === null ? null : invalid()) : address(value[i]));
  const cents = decimal(value[10], MAX / 10000n, true);
  const micros = decimal(value[11], MAX, true);
  if (BigInt(cents) * 10000n !== BigInt(micros)) return invalid();
  const context: ReservationContext = ["mbwb.reservation.context.v1", uuid(value[1]), uuid(value[2]), uuid(value[3]), parsedMode, "11155111", address(value[6]), route[0], route[1], route[2], cents, micros, direction(value[12]), decimal(value[13], BigInt(Number.MAX_SAFE_INTEGER)), decimal(value[14], MAX, true)];
  if (Buffer.byteLength(JSON.stringify(context)) > 4096) return invalid();
  return context;
}
export function parseReservationExpected(value: unknown): ReservationExpected {
  const data = object(value, EXPECTED_KEYS);
  const expected = { ledgerId: uuid(data.ledgerId), accountId: uuid(data.accountId), operationId: uuid(data.operationId), mode: mode(data.mode), amountMicros: decimal(data.amountMicros, MAX, true), direction: direction(data.direction) };
  if (BigInt(expected.amountMicros) % 10000n !== 0n || Buffer.byteLength(JSON.stringify(expected)) > 4096) return invalid();
  return expected;
}
export function reservationExpected(value: ReservationContext): ReservationExpected {
  const c = parseReservationContext(value);
  return parseReservationExpected({ledgerId:c[1], accountId:c[2], operationId:c[3], mode:c[4], amountMicros:c[11], direction:c[12]});
}
function state(value: unknown): ReservationState {
  const data = object(value, ["buckets", "remainders"]);
  if (!Array.isArray(data.buckets) || data.buckets.length !== 4 || !Array.isArray(data.remainders) || data.remainders.length !== 2) return invalid();
  return {
    buckets: [decimal(data.buckets[0]), decimal(data.buckets[1]), decimal(data.buckets[2]), decimal(data.buckets[3])],
    remainders: [decimal(data.remainders[0], 9999n), decimal(data.remainders[1], 9999n)],
  };
}
function transition(c: ReservationContext, before: ReservationState, after: ReservationState): void {
  for (const s of [before, after]) {
    const total = s.buckets.reduce((sum, v) => sum + BigInt(v), 0n) * 10000n + s.remainders.reduce((sum, v) => sum + BigInt(v), 0n);
    if (total !== BigInt(c[14])) invalid();
  }
  const source = c[12] === 0 ? 0 : 2;
  const amount = BigInt(c[10]);
  if (BigInt(before.buckets[source]) < amount) invalid();
  if (!before.remainders.every((v,i) => v === after.remainders[i])) invalid();
  before.buckets.forEach((v,i) => {
    const expected = BigInt(v) + (i === source ? -amount : i === source + 1 ? amount : 0n);
    if (expected !== BigInt(after.buckets[i])) invalid();
  });
}
function commitment(c: ReservationContext, s: ReservationState, salt: string, side: "before" | "after"): string {
  const numbers = Buffer.alloc(36);
  s.buckets.forEach((v,i) => numbers.writeBigUInt64BE(BigInt(v),i * 8));
  s.remainders.forEach((v,i) => numbers.writeUInt16BE(Number(v),32 + i * 2));
  return hash(Buffer.concat([Buffer.from(`mbwb.reserve.${side}.v1`, "ascii"), Buffer.from(hash(JSON.stringify(c)), "hex"), numbers, Buffer.from(salt,"hex")]));
}
function payload(a: Pick<ReservationAttestation,"context" | "beforeCommitment" | "afterCommitment">): Buffer {
  return Buffer.from(JSON.stringify(["mbwb.reservation.attestation.v1",hash(JSON.stringify(a.context)),a.beforeCommitment,a.afterCommitment]));
}
function attestation(value: unknown): ReservationAttestation {
  const d = object(value, ATTESTATION_KEYS);
  return {context:parseReservationContext(d.context),beforeCommitment:hex(d.beforeCommitment),afterCommitment:hex(d.afterCommitment),keyId:hex(d.keyId),signature:base64(d.signature,64)};
}
export function publicReservation(capture: ReservationAttestation): ReservationAttestation {
  return attestation({context:capture.context,beforeCommitment:capture.beforeCommitment,afterCommitment:capture.afterCommitment,keyId:capture.keyId,signature:capture.signature});
}
export function sameReservationAttestation(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(publicReservation(left as ReservationAttestation))
      === JSON.stringify(publicReservation(right as ReservationAttestation));
  } catch {
    return false;
  }
}
export function createReservationCapture(value: ReservationContext, beforeValue: ReservationState, afterValue: ReservationState, signer: ReservationSigner): ReservationCapture {
  const context = parseReservationContext(value), before = state(beforeValue), after = state(afterValue);
  transition(context,before,after);
  const beforeSalt = randomBytes(32).toString("hex"), afterSalt = randomBytes(32).toString("hex");
  const unsigned = {context,beforeCommitment:commitment(context,before,beforeSalt,"before"),afterCommitment:commitment(context,after,afterSalt,"after")};
  const signed = signer(payload(unsigned));
  return parseReservationCapture({...unsigned,...signed,witness:{beforeBuckets:before.buckets,afterBuckets:after.buckets,beforeRemainders:before.remainders,afterRemainders:after.remainders,beforeSalt,afterSalt}});
}
export function parseReservationCapture(value: unknown): ReservationCapture {
  const d = object(value,[...ATTESTATION_KEYS,"witness"]);
  const a = publicReservation(d as unknown as ReservationAttestation);
  const w = object(d.witness,["beforeBuckets","afterBuckets","beforeRemainders","afterRemainders","beforeSalt","afterSalt"]);
  const before = state({buckets:w.beforeBuckets,remainders:w.beforeRemainders}), after = state({buckets:w.afterBuckets,remainders:w.afterRemainders});
  const beforeSalt = hex(w.beforeSalt), afterSalt = hex(w.afterSalt);
  transition(a.context,before,after);
  if (commitment(a.context,before,beforeSalt,"before") !== a.beforeCommitment || commitment(a.context,after,afterSalt,"after") !== a.afterCommitment) return invalid();
  return {...a,witness:{beforeBuckets:before.buckets,afterBuckets:after.buckets,beforeRemainders:before.remainders,afterRemainders:after.remainders,beforeSalt,afterSalt}};
}
export function verifyReservationAttestation(value: unknown, publicKey: KeyObject): boolean {
  try {
    const a = publicReservation(value as ReservationAttestation);
    if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519") return false;
    return a.keyId === hash(publicKey.export({format:"der",type:"spki"})) && verify(null,payload(a),publicKey,Buffer.from(a.signature,"base64"));
  } catch { return false; }
}
export function reservationPublicInputs(value: ReservationAttestation): string[] {
  const a = publicReservation(value);
  return [...Buffer.from(hash(JSON.stringify(a.context)),"hex"),...Buffer.from(a.beforeCommitment,"hex"),...Buffer.from(a.afterCommitment,"hex"),a.context[10],a.context[11],a.context[14],a.context[12]].map(v => `0x${BigInt(v).toString(16).padStart(64,"0")}`);
}
export function reservationNoirInputs(value: ReservationCapture) {
  const c = parseReservationCapture(value), w = c.witness;
  const bytes = (v: string) => Array.from(Buffer.from(v,"hex"));
  return {context_digest:bytes(hash(JSON.stringify(c.context))),before_commitment:bytes(c.beforeCommitment),after_commitment:bytes(c.afterCommitment),amount_cents:c.context[10],amount_micros:c.context[11],total_micros:c.context[14],direction:c.context[12],before_buckets:[...w.beforeBuckets],after_buckets:[...w.afterBuckets],before_remainders:[...w.beforeRemainders],after_remainders:[...w.afterRemainders],before_salt:bytes(w.beforeSalt),after_salt:bytes(w.afterSalt)};
}
export function parseReservationCertificate(value: unknown, expectedValue: ReservationExpected, trust: ProofTrust): ReservationCertificate {
  const expected = parseReservationExpected(expectedValue);
  hex(trust.circuitDigest); hex(trust.verificationKeyDigest);
  if (!Number.isSafeInteger(trust.proofBytes) || trust.proofBytes < 1 || trust.proofBytes > 32768) return invalid();
  const d = object(value,CERTIFICATE_KEYS);
  if (d.schema !== "mbwb.reservation.certificate.v1" || d.protocol !== "ultrahonk-evm-zk") return invalid();
  const a = publicReservation(d as unknown as ReservationAttestation);
  if (JSON.stringify(reservationExpected(a.context)) !== JSON.stringify(expected)) return invalid();
  const p = object(d.proof,["circuitDigest","verificationKeyDigest","publicInputs","proof"]);
  const inputs = reservationPublicInputs(a), publicInputs = p.publicInputs;
  if (p.circuitDigest !== trust.circuitDigest || p.verificationKeyDigest !== trust.verificationKeyDigest || !Array.isArray(publicInputs) || publicInputs.length !== 100 || !inputs.every((input, i) => publicInputs[i] === input)) return invalid();
  const result: ReservationCertificate = {schema:"mbwb.reservation.certificate.v1",protocol:"ultrahonk-evm-zk",...a,proof:{circuitDigest:trust.circuitDigest,verificationKeyDigest:trust.verificationKeyDigest,publicInputs:inputs,proof:base64(p.proof,trust.proofBytes)}};
  if (Buffer.byteLength(JSON.stringify(result)) + 1 > RESERVATION_CERTIFICATE_MAX_BYTES) return invalid();
  return result;
}
export function serializeReservationCertificate(value: ReservationCertificate): string {
  const cert = parseReservationCertificate(value,reservationExpected(value.context),{circuitDigest:value.proof.circuitDigest,verificationKeyDigest:value.proof.verificationKeyDigest,proofBytes:Buffer.from(value.proof.proof,"base64").length});
  return JSON.stringify(cert) + "\n";
}
export function parseReservationCertificateBytes(bytes: Uint8Array, expected: ReservationExpected, trust: ProofTrust): ReservationCertificate {
  if (bytes.byteLength > RESERVATION_CERTIFICATE_MAX_BYTES) return invalid();
  const text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
  const cert = parseReservationCertificate(JSON.parse(text),expected,trust);
  if (serializeReservationCertificate(cert) !== text) return invalid();
  return cert;
}
