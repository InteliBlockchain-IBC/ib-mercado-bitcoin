import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, copyFileSync, truncateSync, writeFileSync, unlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfflineRuntime, readPublicParameters, ZK_OPTIONS } from '../../private-ledger-snapshot/lib/runtime.mjs';
import { readParameterManifest, PARAMETER_DIRECTORY, readVerificationKey } from '../lib/artifacts.mjs';
import { checkReservationProof, proveReservation } from '../lib/proof.mjs';
import { fixture } from './fixture.mjs';
import { networkIsAvailable, withoutNetwork } from './network.mjs';

function cache() {
  const directory = mkdtempSync(join(tmpdir(), 'reservation-cache-'));
  const manifest = readParameterManifest();
  for (const file of manifest.files) copyFileSync(join(PARAMETER_DIRECTORY, file.name), join(directory, file.name));
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { directory, manifest };
}

test('absent, truncated, corrupt and excessive public parameters fail before WASM with network available', async t => {
  await networkIsAvailable();
  const { directory, manifest } = cache();
  const compile = t.mock.method(WebAssembly, 'compile', () => { throw new Error('backend initialization attempted'); });
  try {
    const { attempts } = await withoutNetwork(t, async () => {
      const localManifest = join(directory, 'manifest.json');
      const originalManifest = readFileSync(localManifest);
      unlinkSync(localManifest);
      await assert.rejects(createOfflineRuntime(directory, manifest), /PUBLIC_PARAMETERS_UNAVAILABLE/);
      writeFileSync(localManifest, originalManifest.subarray(0, originalManifest.length - 1));
      await assert.rejects(createOfflineRuntime(directory, manifest), /PUBLIC_PARAMETERS_UNAVAILABLE/);
      writeFileSync(localManifest, originalManifest);
      for (const file of manifest.files) {
        const path = join(directory, file.name);
        const original = readFileSync(path);
        unlinkSync(path);
        await assert.rejects(createOfflineRuntime(directory, manifest), /PUBLIC_PARAMETERS_UNAVAILABLE/);
        writeFileSync(path, original);
        truncateSync(path, original.length - 1);
        await assert.rejects(createOfflineRuntime(directory, manifest), /PUBLIC_PARAMETERS_UNAVAILABLE/);
        writeFileSync(path, Buffer.concat([original, Buffer.of(0)]));
        await assert.rejects(createOfflineRuntime(directory, manifest), /PUBLIC_PARAMETERS_UNAVAILABLE/);
        const damaged = Buffer.from(original);
        damaged[0] ^= 1;
        writeFileSync(path, damaged);
        await assert.rejects(createOfflineRuntime(directory, manifest), /PUBLIC_PARAMETERS_UNAVAILABLE/);
        writeFileSync(path, original);
      }
      assert.throws(() => readPublicParameters(directory, { ...manifest, files: [] }), /PARAMETERS/);
      assert.throws(() => readPublicParameters(directory, { ...manifest, sdk: 'untrusted' }), /PARAMETERS/);
      assert.throws(() => readPublicParameters(directory, { ...manifest, files: manifest.files.map(file => ({ ...file, name: '../' + file.name })) }), /PARAMETERS/);
    });
    assert.deepEqual(attempts, []);
    assert.equal(compile.mock.callCount(), 0);
  } finally { rmSync(directory, { recursive: true }); }
});

test('valid real verifier uses retained public bytes, never SDK downloader or native fallback', { timeout: 60000 }, async t => {
  const { capture } = fixture();
  const certificate = await proveReservation(capture);
  await networkIsAvailable();
  const { directory, manifest } = cache();
  const originalCompile = WebAssembly.compile;
  const compile = t.mock.method(WebAssembly, 'compile', function (...args) {
    // Parameter files disappear after preflight but before backend allocation completes.
    for (const file of manifest.files) unlinkSync(join(directory, file.name));
    return originalCompile.apply(WebAssembly, args);
  });
  try {
    const { attempts, value } = await withoutNetwork(t, async () => {
      const api = await createOfflineRuntime(directory, manifest);
      try {
        return await checkReservationProof({ publicInputs: certificate.proof.publicInputs, proof: new Uint8Array(Buffer.from(certificate.proof.proof, 'base64')) }, readVerificationKey(), api);
      } finally { await api.destroy(); }
    });
    assert.equal(value, true);
    assert.deepEqual(attempts, []);
    assert.equal(compile.mock.callCount(), 1);
  } finally { rmSync(directory, { recursive: true }); }
});

test('ZK target is immutable and cannot be supplied by an envelope', () => {
  assert.deepEqual(ZK_OPTIONS, { verifierTarget: 'evm' });
  assert.equal(Object.isFrozen(ZK_OPTIONS), true);
});
