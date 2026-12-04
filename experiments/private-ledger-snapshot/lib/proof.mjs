import { Barretenberg, UltraHonkBackend, UltraHonkVerifierBackend } from "@aztec/bb.js";
import { parsePrivateSnapshot, publicSnapshot, toNoirInputs } from "../../../src/lib/domain/private-snapshot.ts";
import { parsePrivateProof, createPrivateProof } from "../../../src/lib/domain/private-proof.ts";
import { readCircuit, readVerificationKey, TRUST } from "./artifacts.ts";
import { invalidProofEncoding } from "./verification-error.mjs";

// 'evm' habilita ZK nesta versão. 'evm-no-zk' e disableZk não são aceitos por este protocolo.
const OPTIONS = Object.freeze({ verifierTarget: "evm" });

export async function proveSnapshot(value) {
  const snapshot = parsePrivateSnapshot(value);
  const circuit = readCircuit();
  readVerificationKey();
  const { Noir } = await import("@noir-lang/noir_js");
  const { witness } = await new Noir(circuit).execute(toNoirInputs(snapshot));
  const api = await Barretenberg.new({ threads: 1 });
  try {
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    const result = await backend.generateProof(witness, OPTIONS);
    return createPrivateProof(result, publicSnapshot(snapshot), TRUST);
  } finally {
    await api.destroy();
  }
}

export async function checkSnapshotProof(proof, verificationKey, api) {
  try {
    const verifier = new UltraHonkVerifierBackend(api);
    return await verifier.verifyProof({ ...proof, verificationKey }, OPTIONS);
  } catch (error) {
    if (invalidProofEncoding(error)) return false;
    throw error;
  }
}

/** Usa apenas a referência pública retida pelo verificador e uma chave local fixada. */
export async function verifySnapshotProof(value, expected) {
  const proof = parsePrivateProof(value, expected, TRUST);
  const verificationKey = readVerificationKey();
  const api = await Barretenberg.new({ threads: 1 });
  try {
    return await checkSnapshotProof(proof, verificationKey, api);
  } finally {
    await api.destroy();
  }
}
