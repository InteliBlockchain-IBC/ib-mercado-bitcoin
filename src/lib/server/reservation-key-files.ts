import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { resolve, dirname, basename, join } from "node:path";
import { writeBytesExclusive } from "../../../experiments/private-ledger-snapshot/lib/files.ts";
import { readReservationPrivateKey, readReservationPublicKey, reservationKeyId } from "./reservation-key.ts";

function physicalOutput(path: string): string {
  const absolute = resolve(path);
  return join(realpathSync(dirname(absolute)), basename(absolute));
}
function mustBeAbsent(path: string): void {
  try { lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new Error("ISSUER_OUTPUT_EXISTS: escolha um destino novo.");
}
export function createReservationKeyFiles(privatePath: string, publicPath: string): void {
  if (physicalOutput(privatePath) === physicalOutput(publicPath)) throw new Error("ISSUER_PATH_COLLISION: os caminhos devem ser diferentes.");
  mustBeAbsent(privatePath); mustBeAbsent(publicPath);
  const pair = generateKeyPairSync("ed25519");
  writeBytesExclusive(privatePath, pair.privateKey.export({ type: "pkcs8", format: "pem" }));
  // Se a publicação da pública falhar, a privada fica preservada para export-public.
  exportReservationPublicKey(privatePath, publicPath);
}
export function exportReservationPublicKey(privatePath: string, publicPath: string): void {
  if (physicalOutput(privatePath) === physicalOutput(publicPath)) throw new Error("ISSUER_PATH_COLLISION: os caminhos devem ser diferentes.");
  const publicKey = createPublicKey(readReservationPrivateKey(privatePath));
  try {
    mustBeAbsent(publicPath);
  } catch {
    const existing = readReservationPublicKey(publicPath);
    if (reservationKeyId(existing) !== reservationKeyId(publicKey)) throw new Error("ISSUER_OUTPUT_EXISTS: a pública existente pertence a outra chave.");
    return;
  }
  writeBytesExclusive(publicPath, publicKey.export({ type: "spki", format: "pem" }));
}
