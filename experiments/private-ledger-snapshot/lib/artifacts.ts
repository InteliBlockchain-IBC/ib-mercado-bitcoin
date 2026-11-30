import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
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

function parseCircuit(circuit: unknown) {
  if (!circuit || typeof circuit !== "object" || !("bytecode" in circuit) || typeof circuit.bytecode !== "string"
    || !("abi" in circuit) || !circuit.abi || typeof circuit.abi !== "object"
    || !("parameters" in circuit.abi) || !Array.isArray(circuit.abi.parameters)
    || sha256(Buffer.from(circuit.bytecode, "base64")) !== TRUST.circuitDigest) throw new Error();
  return { bytecode: circuit.bytecode, abi: circuit.abi };
}

export function readCircuit(path = CIRCUIT_FILE) {
  try {
    return parseCircuit(readJson(path, 4 * 1024 * 1024));
  } catch {
    throw new Error("UNTRUSTED_PROOF_ARTIFACT: prepare o circuito fixado antes de gerar provas.");
  }
}

/** Confere também ABI e fontes; CRLF e LF representam o mesmo checkout de texto. */
export function readPinnedCircuit(path = join(ROOT, "release/circuit.json"), sourceDirectory = join(ROOT, "circuit")) {
  try {
    const text = (file: string) => readBytes(file, 4 * 1024 * 1024).toString("utf8").replace(/\r\n/g, "\n");
    const sources = JSON.stringify([text(join(sourceDirectory, "Nargo.toml")), text(join(sourceDirectory, "src/main.nr"))]);
    const artifact = text(path);
    if (sha256(Buffer.from(sources)) !== manifest.sourceFilesSha256
      || sha256(Buffer.from(artifact)) !== manifest.artifactFileSha256) throw new Error();
    return parseCircuit(JSON.parse(artifact));
  } catch {
    throw new Error("UNTRUSTED_PROOF_ARTIFACT: fontes ou artefato portátil divergem dos hashes fixados.");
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
