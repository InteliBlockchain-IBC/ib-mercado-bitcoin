import { readFileSync, openSync, closeSync, fstatSync, readSync, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function loadBackendClasses() {
  return import('@aztec/bb.js');
}
export const ZK_OPTIONS = Object.freeze({ verifierTarget: 'evm' });
export const SDK_VERSION = '5.0.0-nightly.20260324';
const SDK_ROOT = new URL('../node_modules/@aztec/bb.js/', import.meta.url);
const WASM_PATH = fileURLToPath(new URL('dest/node/barretenberg_wasm/barretenberg-threads.wasm.gz', SDK_ROOT));
const WASM_BYTES = 2785026;
const WASM_SHA256 = 'f7dbd578247077bd089e3014c6ebb0dad9e4898460128b83f8e463da379c3b66';
const PARAMETER_SIZES = Object.freeze({
  'bn254_g1.dat': 2 ** 20 * 64,
  'bn254_g2.dat': 128,
  'grumpkin_g1.flat.dat': 2 ** 16 * 64,
});

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readPinnedFile(path, size, digest) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== size) throw new Error('size');
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, bytes, offset, size - offset, offset);
      if (count === 0) throw new Error('truncated');
      offset += count;
    }
    if (fstatSync(fd).size !== size || sha256(bytes) !== digest) throw new Error('digest');
    return bytes;
  } finally { closeSync(fd); }
}

/** All CRS bytes are authenticated and retained before allocating a backend. */
export function readPublicParameters(directory, manifest) {
  try {
    if (manifest?.schema !== 'mbwb.reservation.parameters.v1' || manifest.backend !== 'Wasm' || manifest.sdk !== SDK_VERSION || !Array.isArray(manifest.files) || manifest.files.length !== 3) throw new Error('manifest');
    const names = manifest.files.map(file => file.name);
    if (new Set(names).size !== 3 || names.some(name => !(name in PARAMETER_SIZES))) throw new Error('names');
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    if (manifestBytes.length > 4096) throw new Error('manifest size');
    readPinnedFile(join(directory, 'manifest.json'), manifestBytes.length, sha256(manifestBytes));
    return Object.fromEntries(manifest.files.map(file => {
      if (file.bytes !== PARAMETER_SIZES[file.name] || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('pin');
      return [file.name, readPinnedFile(join(directory, file.name), file.bytes, file.sha256)];
    }));
  } catch {
    throw new Error('PUBLIC_PARAMETERS_UNAVAILABLE: prepare the dedicated pinned parameter cache explicitly.');
  }
}

function assertSdk() {
  const metadata = JSON.parse(readFileSync(new URL('package.json', SDK_ROOT), 'utf8'));
  if (metadata.version !== SDK_VERSION) throw new Error('UNTRUSTED_SDK_VERSION');
}

/**
 * bb.js 5.0.0-nightly.20260324 public Barretenberg.new initializes downloader-
 * enabled CRS finders and may fall back from native to WASM. This pinned internal
 * factory omits that initialization. We initialize SRS using only retained bytes;
 * there is no CRS finder, native binary, HOME cache, or network fallback here.
 * Recheck the internal factory contract when upgrading the pinned SDK.
 */
export async function createOfflineRuntime(directory, manifest) {
  const parameters = readPublicParameters(directory, manifest);
  assertSdk();
  try { readPinnedFile(WASM_PATH, WASM_BYTES, WASM_SHA256); }
  catch { throw new Error('UNTRUSTED_SDK_WASM'); }
  const { createAsyncBackend } = await import(new URL('dest/node/bb_backends/node/index.js', SDK_ROOT));
  const api = await createAsyncBackend('Wasm', { threads: 1, wasmPath: WASM_PATH }, () => {});
  try {
    await api.srsInitSrs({ pointsBuf: parameters['bn254_g1.dat'], numPoints: 2 ** 20, g2Point: parameters['bn254_g2.dat'] });
    await api.srsInitGrumpkinSrs({ pointsBuf: parameters['grumpkin_g1.flat.dat'], numPoints: 2 ** 16 });
    return api;
  } catch (error) {
    await api.destroy();
    throw error;
  }
}

export async function executeCircuit(circuit, inputs) {
  const { Noir } = await import('@noir-lang/noir_js');
  return new Noir(circuit).execute(inputs);
}

/** Only the explicit online prepare command calls this SDK downloader. */
export async function downloadPublicParameters() {
  assertSdk();
  const { NetCrs, NetGrumpkinCrs } = await import(new URL('dest/node/crs/net_crs.js', SDK_ROOT));
  const crs = new NetCrs(2 ** 20);
  const grumpkin = new NetGrumpkinCrs(2 ** 16);
  return {
    'bn254_g1.dat': await readDownload(await crs.streamG1Data(), PARAMETER_SIZES['bn254_g1.dat']),
    'bn254_g2.dat': await readDownload(await crs.streamG2Data(), PARAMETER_SIZES['bn254_g2.dat']),
    'grumpkin_g1.flat.dat': await readDownload(await grumpkin.streamG1Data(), PARAMETER_SIZES['grumpkin_g1.flat.dat']),
  };
}

async function readDownload(stream, size) {
  const reader = stream.getReader();
  const bytes = Buffer.alloc(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw new Error('PUBLIC_PARAMETERS_TOO_LARGE');
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== size) throw new Error('PUBLIC_PARAMETERS_TRUNCATED');
    return bytes;
  } finally { await reader.cancel(); }
}
