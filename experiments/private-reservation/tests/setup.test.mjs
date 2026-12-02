import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { readPinnedCircuit, readVerificationKey, readParameterManifest, ROOT, manifest } from '../lib/artifacts.mjs';
import { sha256 } from '../../private-ledger-snapshot/lib/runtime.mjs';

const nativeCompilerAvailable = process.platform === 'linux' && process.arch === 'x64'
  && existsSync(join(ROOT, '../private-ledger-snapshot/.tools/nargo'));

function text(path) { return readFileSync(path, 'utf8'); }

test('minimal release has exactly the new ABI and no host/compiler metadata', () => {
  const circuit = readPinnedCircuit();
  assert.deepEqual(Object.keys(circuit), ['abi', 'bytecode']);
  assert.deepEqual(circuit.abi.parameters.filter(p => p.visibility === 'public').map(p => p.name), ['context_digest','before_commitment','after_commitment','amount_cents','amount_micros','total_micros','direction']);
  assert.equal(manifest.publicInputs, 100);
  assert.equal(readVerificationKey().length, manifest.verificationKeyBytes);
  assert.equal(readParameterManifest().backend, 'Wasm');
  assert.equal(sha256(Buffer.from(circuit.bytecode, 'base64')), manifest.circuitDigest);
  assert.equal(/\/home\/|file_map|debug_symbols|noir_version/.test(text(join(ROOT, 'release/circuit.json'))), false);
});

test('source, ABI, bytecode, VK and parameter manifest mutations are individually rejected', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'reservation-pins-'));
  const source = join(temporary, 'circuit');
  mkdirSync(join(source, 'src'), { recursive: true });
  copyFileSync(join(ROOT, 'circuit/Nargo.toml'), join(source, 'Nargo.toml'));
  copyFileSync(join(ROOT, 'circuit/src/main.nr'), join(source, 'src/main.nr'));
  const artifact = join(temporary, 'circuit.json');
  const key = join(temporary, 'key.json');
  const params = join(temporary, 'parameters.json');
  try {
    const original = text(join(ROOT, 'release/circuit.json'));
    writeFileSync(artifact, original);
    assert.deepEqual(readPinnedCircuit(artifact, source), readPinnedCircuit());
    writeFileSync(join(source, 'src/main.nr'), text(join(source, 'src/main.nr')) + '\n// drift\n');
    assert.throws(() => readPinnedCircuit(artifact, source), /UNTRUSTED_RESERVATION_ARTIFACT/);
    copyFileSync(join(ROOT, 'circuit/src/main.nr'), join(source, 'src/main.nr'));
    const circuit = JSON.parse(original);
    writeFileSync(artifact, JSON.stringify({ ...circuit, abi: { ...circuit.abi, parameters: [] } }) + '\n');
    assert.throws(() => readPinnedCircuit(artifact, source), /UNTRUSTED_RESERVATION_ARTIFACT/);
    writeFileSync(artifact, JSON.stringify({ ...circuit, bytecode: Buffer.from('invalid bytecode').toString('base64') }) + '\n');
    assert.throws(() => readPinnedCircuit(artifact, source), /UNTRUSTED_RESERVATION_ARTIFACT/);
    const originalKey = JSON.parse(text(join(ROOT, 'release/verification-key.json')));
    const bytes = Buffer.from(originalKey.verificationKey, 'base64'); bytes[0] ^= 1;
    writeFileSync(key, JSON.stringify({ verificationKey: bytes.toString('base64') }) + '\n');
    assert.throws(() => readVerificationKey(key), /UNTRUSTED_RESERVATION_ARTIFACT/);
    writeFileSync(params, text(join(ROOT, 'release/parameters.json')).replace('Wasm', 'NativeUnixSocket'));
    assert.throws(() => readParameterManifest(params), /UNTRUSTED_RESERVATION_PARAMETERS/);
    // A checkout with CRLF is the same pinned text release.
    writeFileSync(artifact, original.replace(/\r?\n/g, '\r\n'));
    writeFileSync(join(source, 'Nargo.toml'), text(join(source, 'Nargo.toml')).replace(/\r?\n/g, '\r\n'));
    writeFileSync(join(source, 'src/main.nr'), text(join(source, 'src/main.nr')).replace(/\r?\n/g, '\r\n'));
    assert.deepEqual(readPinnedCircuit(artifact, source), readPinnedCircuit());
    writeFileSync(key, text(join(ROOT, 'release/verification-key.json')).replace(/\r?\n/g, '\r\n'));
    writeFileSync(params, text(join(ROOT, 'release/parameters.json')).replace(/\r?\n/g, '\r\n'));
    assert.deepEqual(readVerificationKey(key), readVerificationKey());
    assert.deepEqual(readParameterManifest(params), readParameterManifest());
  } finally { rmSync(temporary, { recursive: true }); }
});

test('setup rebuild recompiles the pinned source and derives the same evm ZK verification key', { timeout: 60000, skip: !nativeCompilerAvailable && 'optional pinned Linux x64 compiler absent; portable setup and proofs still run' }, () => {
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts/setup.mjs'), '--rebuild'], { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /16 tests passed/);
  assert.match(result.stdout, /match the pinned release/);
});

test('portable setup needs no nargo or native bb, and invalid arguments fail closed', { timeout: 60000 }, () => {
  const setup = join(ROOT, 'scripts/setup.mjs');
  const result = spawnSync(process.execPath, [setup], { encoding: 'utf8', timeout: 60000, env: { PATH: '', NARGO_BIN: '/does-not-exist', BB_BINARY_PATH: '/does-not-exist' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(spawnSync(process.execPath, [setup, '--unexpected'], { encoding: 'utf8', timeout: 60000 }).status, 2);
});
