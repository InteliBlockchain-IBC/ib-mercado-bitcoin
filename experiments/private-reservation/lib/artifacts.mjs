import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../private-ledger-snapshot/lib/runtime.mjs';
import manifest from '../manifest.json' with { type: 'json' };

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const TRUST = Object.freeze({
  circuitDigest: manifest.circuitDigest,
  verificationKeyDigest: manifest.verificationKeyDigest,
  proofBytes: manifest.proofBytes,
});
export const PARAMETER_DIRECTORY = process.env.MB_RESERVATION_CRS_PATH ?? join(ROOT, '.parameters');
const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;

function bytes(path, limit = MAX_ARTIFACT_BYTES) {
  const data = readFileSync(path);
  if (data.length > limit) throw new Error('size');
  return data;
}
function text(path) { return bytes(path).toString('utf8').replace(/\r\n/g, '\n'); }
export function sourceDigest(directory = join(ROOT, 'circuit')) {
  return sha256(Buffer.from(JSON.stringify([text(join(directory, 'Nargo.toml')), text(join(directory, 'src/main.nr'))])));
}
export function readPinnedCircuit(path = join(ROOT, 'release/circuit.json'), sourceDirectory = join(ROOT, 'circuit')) {
  try {
    const artifact = text(path);
    if (sourceDigest(sourceDirectory) !== manifest.sourceFilesSha256 || sha256(Buffer.from(artifact)) !== manifest.artifactFileSha256) throw new Error('pin');
    const circuit = JSON.parse(artifact);
    if (Object.keys(circuit).join(',') !== 'abi,bytecode' || sha256(Buffer.from(circuit.bytecode, 'base64')) !== TRUST.circuitDigest) throw new Error('bytecode');
    return circuit;
  } catch { throw new Error('UNTRUSTED_RESERVATION_ARTIFACT: source, ABI or bytecode does not match the pinned release.'); }
}
export function readVerificationKey(path = join(ROOT, 'release/verification-key.json')) {
  try {
    const wire = Buffer.from(bytes(path, 8192).toString('utf8').replace(/\r\n/g, '\n'));
    if (sha256(wire) !== manifest.verificationKeyFileSha256) throw new Error('file');
    const value = JSON.parse(wire);
    if (Object.keys(value).join(',') !== 'verificationKey' || typeof value.verificationKey !== 'string') throw new Error('format');
    const key = Buffer.from(value.verificationKey, 'base64');
    if (key.toString('base64') !== value.verificationKey || key.length !== manifest.verificationKeyBytes || sha256(key) !== TRUST.verificationKeyDigest) throw new Error('key');
    return new Uint8Array(key);
  } catch { throw new Error('UNTRUSTED_RESERVATION_ARTIFACT: verification key does not match the pinned release.'); }
}
export function readParameterManifest(path = join(ROOT, 'release/parameters.json')) {
  try {
    const data = Buffer.from(bytes(path, 4096).toString('utf8').replace(/\r\n/g, '\n'));
    if (sha256(data) !== manifest.parameterManifestSha256) throw new Error('manifest');
    return JSON.parse(data);
  } catch { throw new Error('UNTRUSTED_RESERVATION_PARAMETERS'); }
}
export { manifest };
