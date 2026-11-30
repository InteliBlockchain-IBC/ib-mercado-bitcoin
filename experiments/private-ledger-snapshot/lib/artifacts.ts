import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import manifest from "../manifest.json" with { type: "json" };
import { readBytes, readJson } from "./files.ts";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const TRUST = {
  circuitDigest: manifest.circuitDigest,
  verificationKeyDigest: manifest.verificationKeyDigest,
} as const;
export const CIRCUIT_FILE = fileURLToPath(new URL("../.artifacts/circuit.json", import.meta.url));
export const KEY_FILE = fileURLToPath(new URL("../.artifacts/verification-key.bin", import.meta.url));

const KEY_ERROR = "UNTRUSTED_PROOF_ARTIFACT: a chave verificadora não corresponde ao circuito fixado.";
export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readCircuit(path = CIRCUIT_FILE) {
  try {
    const circuit = readJson(path, 4 * 1024 * 1024);
    if (!circuit || typeof circuit !== "object" || !("bytecode" in circuit) || typeof circuit.bytecode !== "string"
      || !("abi" in circuit) || !circuit.abi || typeof circuit.abi !== "object"
      || !("parameters" in circuit.abi) || !Array.isArray(circuit.abi.parameters)
      || sha256(Buffer.from(circuit.bytecode, "base64")) !== TRUST.circuitDigest) throw new Error();
    // O bytecode é fixado acima; o ABI é consumido apenas pelo gerador local de witness.
    // O verificador não recebe ABI nem circuito do produtor da prova.
    return { ...circuit, bytecode: circuit.bytecode, abi: circuit.abi };
  } catch {
    throw new Error("UNTRUSTED_PROOF_ARTIFACT: compile o circuito fixado antes de gerar provas.");
  }
}

export function validateVerificationKey(key: Uint8Array): Uint8Array {
  if (key.length !== 1_888 || sha256(key) !== TRUST.verificationKeyDigest) throw new Error(KEY_ERROR);
  return new Uint8Array(key);
}

export function readVerificationKey(path = KEY_FILE): Uint8Array {
  try {
    return validateVerificationKey(readBytes(path, 1_888));
  } catch {
    throw new Error(KEY_ERROR);
  }
}
