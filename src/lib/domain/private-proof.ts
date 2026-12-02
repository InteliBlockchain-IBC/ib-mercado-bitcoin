import { BridgeError } from "./money.ts";
import { expectedPublicInputs, type ExpectedSnapshot } from "./private-snapshot.ts";

export const PRIVATE_PROOF_SCHEMA = "mbwb.private.proof.v1";
export const PRIVATE_PROOF_PROTOCOL = "ultrahonk-evm-zk";
export const PRIVATE_PROOF_BYTES = 8_768;
const PUBLIC_INPUT_COUNT = 81;
const ENVELOPE_KEYS = ["schema", "protocol", "circuitDigest", "verificationKeyDigest", "publicInputs", "proof"];
const DIGEST = /^[0-9a-f]{64}$/;
const FIELD = /^0x[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface ProofTrust {
  readonly circuitDigest: string;
  readonly verificationKeyDigest: string;
}

export interface PrivateProofEnvelope extends ProofTrust {
  readonly schema: typeof PRIVATE_PROOF_SCHEMA;
  readonly protocol: typeof PRIVATE_PROOF_PROTOCOL;
  readonly publicInputs: readonly string[];
  readonly proof: string;
}

function invalid(): never {
  throw new BridgeError("INVALID_PRIVATE_PROOF", "A prova não corresponde ao snapshot esperado e ao circuito fixado.");
}

export function parsePrivateProof(value: unknown, expected: ExpectedSnapshot, trust: ProofTrust): {
  proof: Uint8Array; publicInputs: string[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const data = value as Record<string, unknown>;
  if (Object.keys(data).length !== ENVELOPE_KEYS.length || !ENVELOPE_KEYS.every((key) => Object.hasOwn(data, key))) return invalid();
  if (data.schema !== PRIVATE_PROOF_SCHEMA || data.protocol !== PRIVATE_PROOF_PROTOCOL
    || !DIGEST.test(trust.circuitDigest) || !DIGEST.test(trust.verificationKeyDigest)
    || data.circuitDigest !== trust.circuitDigest || data.verificationKeyDigest !== trust.verificationKeyDigest) return invalid();
  const expectedFields = expectedPublicInputs(expected);
  if (!Array.isArray(data.publicInputs) || data.publicInputs.length !== PUBLIC_INPUT_COUNT
    || !data.publicInputs.every((item, index) => typeof item === "string" && FIELD.test(item) && item === expectedFields[index])) return invalid();
  if (typeof data.proof !== "string" || data.proof.length !== Math.ceil(PRIVATE_PROOF_BYTES / 3) * 4 || !BASE64.test(data.proof)) return invalid();
  const proof = Buffer.from(data.proof, "base64");
  if (proof.length !== PRIVATE_PROOF_BYTES || proof.toString("base64") !== data.proof) return invalid();
  return { proof: new Uint8Array(proof), publicInputs: [...expectedFields] };
}

export function createPrivateProof(
  result: { readonly proof: Uint8Array; readonly publicInputs: readonly string[] },
  expected: ExpectedSnapshot,
  trust: ProofTrust,
): PrivateProofEnvelope {
  const envelope: PrivateProofEnvelope = {
    schema: PRIVATE_PROOF_SCHEMA,
    protocol: PRIVATE_PROOF_PROTOCOL,
    circuitDigest: trust.circuitDigest,
    verificationKeyDigest: trust.verificationKeyDigest,
    publicInputs: [...result.publicInputs],
    proof: Buffer.from(result.proof).toString("base64"),
  };
  parsePrivateProof(envelope, expected, trust);
  return envelope;
}
