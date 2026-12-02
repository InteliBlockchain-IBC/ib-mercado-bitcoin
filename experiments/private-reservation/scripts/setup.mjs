import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createOfflineRuntime, loadBackendClasses, ZK_OPTIONS, sha256 } from '../../private-ledger-snapshot/lib/runtime.mjs';
import { readPinnedCircuit, readVerificationKey, readParameterManifest, PARAMETER_DIRECTORY, ROOT, manifest } from '../lib/artifacts.mjs';

export function rebuild(circuit) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('NARGO_PLATFORM_UNSUPPORTED');
  const compiler = resolve(ROOT, '../private-ledger-snapshot/.tools/nargo');
  if (sha256(readFileSync(compiler)) !== manifest.compilerBinarySha256LinuxX64) throw new Error('UNTRUSTED_COMPILER');
  const cwd = join(ROOT, 'circuit');
  for (const args of [['test'], ['compile']]) {
    const result = spawnSync(compiler, args, { cwd, env: { PATH: process.env.PATH }, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0) throw new Error('CIRCUIT_BUILD_FAILED');
    process.stdout.write(result.stdout);
  }
  const compiled = JSON.parse(readFileSync(join(cwd, 'target/private_reservation.json'), 'utf8'));
  if (JSON.stringify({ abi: compiled.abi, bytecode: compiled.bytecode }) !== JSON.stringify(circuit)) throw new Error('UNTRUSTED_RESERVATION_ARTIFACT');
}

export async function setup(args) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--rebuild')) throw new Error('INVALID_SETUP_COMMAND');
  const circuit = readPinnedCircuit();
  const key = readVerificationKey();
  if (args[0] === '--rebuild') rebuild(circuit);
  const api = await createOfflineRuntime(PARAMETER_DIRECTORY, readParameterManifest());
  try {
    const { UltraHonkBackend } = await loadBackendClasses();
    const derived = await new UltraHonkBackend(circuit.bytecode, api).getVerificationKey(ZK_OPTIONS);
    if (!Buffer.from(derived).equals(Buffer.from(key))) throw new Error('UNTRUSTED_RESERVATION_ARTIFACT');
  } finally { await api.destroy(); }
  console.log('Reservation source, ABI, bytecode, ZK verification key and offline parameters match the pinned release.');
}

try { await setup(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message.split(':')[0] : 'SETUP_FAILED');
  process.exitCode = 2;
}
