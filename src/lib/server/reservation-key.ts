import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { readBytes } from "../../../experiments/private-ledger-snapshot/lib/read-files.ts";
import type { ReservationSigner } from "../domain/reservation-types.ts";

const KEY_LIMIT = 16_384;
export interface ReservationKeys {
  readonly publicKey: KeyObject | null;
  readonly keyId: string | null;
  readonly sign: ReservationSigner | null;
}
const unavailable: ReservationKeys = { publicKey: null, keyId: null, sign: null };
export function reservationKeyId(key: KeyObject): string {
  return createHash("sha256").update(createPublicKeyIfPrivate(key).export({ format: "der", type: "spki" })).digest("hex");
}
function createPublicKeyIfPrivate(key: KeyObject): KeyObject {
  return key.type === "private" ? createPublicKey(key) : key;
}
function assertEd25519(key: KeyObject): KeyObject {
  if (key.asymmetricKeyType !== "ed25519") throw new Error("INVALID_ISSUER_KEY: use uma chave Ed25519.");
  return key;
}
export function reservationKeys(publicKey: KeyObject, privateKey?: KeyObject): ReservationKeys {
  assertEd25519(publicKey);
  const keyId = reservationKeyId(publicKey);
  const canSign = privateKey?.type === "private" && privateKey.asymmetricKeyType === "ed25519" && reservationKeyId(privateKey) === keyId;
  return {
    publicKey, keyId,
    sign: canSign ? (bytes) => ({ keyId, signature: sign(null, bytes, privateKey).toString("base64") }) : null,
  };
}
export function readReservationPrivateKey(path: string): KeyObject {
  return assertEd25519(createPrivateKey(readBytes(path, KEY_LIMIT, { private: true })));
}
export function readReservationPublicKey(path: string): KeyObject {
  const bytes = readBytes(path, KEY_LIMIT);
  if (!bytes.toString("ascii").startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("INVALID_ISSUER_PUBLIC_KEY");
  return assertEd25519(createPublicKey(bytes));
}
/** Erros de chave restringem novas reservas, sem impedir a recuperação financeira. */
export function loadReservationKeys(env: Readonly<Record<string, string | undefined>> = process.env): ReservationKeys {
  let publicKey: KeyObject;
  try {
    if (!env.MB_RESERVATION_VERIFY_KEY_PATH) return unavailable;
    publicKey = readReservationPublicKey(env.MB_RESERVATION_VERIFY_KEY_PATH);
  } catch { return unavailable; }
  try {
    return reservationKeys(publicKey, env.MB_RESERVATION_SIGNING_KEY_PATH ? readReservationPrivateKey(env.MB_RESERVATION_SIGNING_KEY_PATH) : undefined);
  } catch { return reservationKeys(publicKey); }
}
