import { trustedPublicKey } from './public-key.mjs';
import { createOfflineRuntime, executeCircuit, loadBackendClasses, ZK_OPTIONS } from '../../private-ledger-snapshot/lib/runtime.mjs';
import { parseReservationCapture, publicReservation, reservationExpected, reservationNoirInputs, parseReservationCertificate, verifyReservationAttestation } from '../../../src/lib/domain/reservation-certificate.ts';
import { readPinnedCircuit, readVerificationKey, readParameterManifest, PARAMETER_DIRECTORY, TRUST } from './artifacts.mjs';
import { invalidProofEncoding } from '../../private-ledger-snapshot/lib/verification-error.mjs';

export async function generateReservationProof(circuit, witness, api) {
  const { UltraHonkBackend } = await loadBackendClasses();
  return new UltraHonkBackend(circuit.bytecode, api).generateProof(witness, ZK_OPTIONS);
}
export async function checkReservationProof(proof, verificationKey, api) {
  const { UltraHonkVerifierBackend } = await loadBackendClasses();
  try {
    return await new UltraHonkVerifierBackend(api).verifyProof({ ...proof, verificationKey }, ZK_OPTIONS);
  } catch (error) {
    if (invalidProofEncoding(error)) return false;
    throw error;
  }
}

export async function proveReservation(value) {
  const capture = parseReservationCapture(value);
  const circuit = readPinnedCircuit();
  readVerificationKey();
  const parameters = readParameterManifest();
  const { witness } = await executeCircuit(circuit, reservationNoirInputs(capture));
  const api = await createOfflineRuntime(PARAMETER_DIRECTORY, parameters);
  try {
    const result = await generateReservationProof(circuit, witness, api);
    const certificate = {
      schema: 'mbwb.reservation.certificate.v1', protocol: 'ultrahonk-evm-zk',
      ...publicReservation(capture),
      proof: { circuitDigest: TRUST.circuitDigest, verificationKeyDigest: TRUST.verificationKeyDigest, publicInputs: result.publicInputs, proof: Buffer.from(result.proof).toString('base64') },
    };
    return parseReservationCertificate(certificate, reservationExpected(capture.context), TRUST);
  } finally { await api.destroy(); }
}

/** Invalid public data returns false; unavailable/corrupt local runtime throws. */
export async function verifyReservation(value, expected, publicKeyValue) {
  let certificate;
  try {
    certificate = parseReservationCertificate(value, expected, TRUST);
    const publicKey = trustedPublicKey(publicKeyValue);
    if (!verifyReservationAttestation(certificate, publicKey)) return false;
  } catch { return false; }
  readPinnedCircuit();
  const verificationKey = readVerificationKey();
  const api = await createOfflineRuntime(PARAMETER_DIRECTORY, readParameterManifest());
  try {
    return await checkReservationProof({
      publicInputs: certificate.proof.publicInputs,
      proof: new Uint8Array(Buffer.from(certificate.proof.proof, 'base64')),
    }, verificationKey, api);
  } finally { await api.destroy(); }
}
