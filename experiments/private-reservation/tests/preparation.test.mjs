import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { downloadPublicParameters, readPublicParameters } from '../../private-ledger-snapshot/lib/runtime.mjs';
import { readParameterManifest, ROOT, PARAMETER_DIRECTORY } from '../lib/artifacts.mjs';
import { trustedPublicKey } from '../lib/public-key.mjs';
import { fixture } from './fixture.mjs';

const prepare = join(ROOT, 'scripts/prepare.mjs');

test('trusted key accepts only Ed25519 public KeyObjects and SPKI PEM, including CRLF', () => {
  const f = fixture();
  const pem = f.publicKey.export({ format: 'pem', type: 'spki' });
  assert.equal(trustedPublicKey(f.publicKey), f.publicKey);
  assert.equal(trustedPublicKey(pem).asymmetricKeyType, 'ed25519');
  assert.equal(trustedPublicKey(pem.replace(/\n/g, '\r\n')).asymmetricKeyType, 'ed25519');
  for (const value of [null, {}, f.privateKey, f.privateKey.export({ format: 'pem', type: 'pkcs8' }), 'x'.repeat(16385), pem + 'trailing']) assert.throws(() => trustedPublicKey(value));
  const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey;
  assert.throws(() => trustedPublicKey(rsa));
  assert.throws(() => trustedPublicKey(rsa.export({ format: 'pem', type: 'spki' })));
});

test('explicit downloader uses only SDK public CRS endpoints and bounded, exact sizes', async t => {
  const manifest = readParameterManifest();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options?.headers?.Range]);
    const name = { 'g1.dat': 'bn254_g1.dat', 'g2.dat': 'bn254_g2.dat', 'grumpkin_g1.dat': 'grumpkin_g1.flat.dat' }[url.split('/').at(-1)];
    return new Response(readFileSync(join(PARAMETER_DIRECTORY, name)), { status: 206 });
  });
  const result = await downloadPublicParameters();
  assert.deepEqual(Object.keys(result), manifest.files.map(file => file.name));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([url]) => url.startsWith('https://crs.aztec-cdn.foundation/')));
  assert.deepEqual(result['bn254_g2.dat'], readFileSync(join(PARAMETER_DIRECTORY, 'bn254_g2.dat')));
});

test('online downloader rejects first excessive byte and truncated parameters before publication', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(67108865), { status: 206 }));
  await assert.rejects(downloadPublicParameters(), /PUBLIC_PARAMETERS_TOO_LARGE/);
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.of(0), { status: 206 }));
  await assert.rejects(downloadPublicParameters(), /PUBLIC_PARAMETERS_TRUNCATED/);
});

test('prepare requires an explicit dedicated path and reuses a fully pinned cache', () => {
  assert.equal(spawnSync(process.execPath, [prepare], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [prepare, '--cache', PARAMETER_DIRECTORY, '--extra'], { encoding: 'utf8' }).status, 2);
  const reused = spawnSync(process.execPath, [prepare, '--cache', PARAMETER_DIRECTORY], { encoding: 'utf8', timeout: 60000 });
  assert.equal(reused.status, 0, reused.stderr);
  assert.match(reused.stdout, /already prepared/);
  const directory = mkdtempSync(join(tmpdir(), 'reservation-partial-'));
  try {
    writeFileSync(join(directory, 'bn254_g1.dat'), 'partial');
    assert.equal(spawnSync(process.execPath, [prepare, '--cache', directory], { encoding: 'utf8', timeout: 60000 }).status, 2);
    assert.equal(readFileSync(join(directory, 'bn254_g1.dat'), 'utf8'), 'partial');
    assert.throws(() => readPublicParameters(directory, readParameterManifest()), /PUBLIC_PARAMETERS/);
  } finally { rmSync(directory, { recursive: true }); }
});

test('explicit prepare publishes only the three public files and pinned manifest; bad hash publishes nothing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reservation-prepare-'));
  const hook = join(directory, 'public-parameter-source.mjs');
  const cache = join(directory, 'fresh-cache');
  const rejected = join(directory, 'rejected-cache');
  const source = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
globalThis.fetch = async url => {
  const name = { 'g1.dat':'bn254_g1.dat', 'g2.dat':'bn254_g2.dat', 'grumpkin_g1.dat':'grumpkin_g1.flat.dat' }[url.split('/').at(-1)];
  const bytes = readFileSync(join(${JSON.stringify(PARAMETER_DIRECTORY)}, name));
  if (process.env.TEST_BAD_PARAMETER === '1' && name === 'bn254_g2.dat') bytes[0] ^= 1;
  return new Response(bytes, { status: 206 });
};`;
  try {
    writeFileSync(hook, source);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, prepare, '--cache', cache], { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(cache).sort(), ['bn254_g1.dat','bn254_g2.dat','grumpkin_g1.flat.dat','manifest.json']);
    assert.equal(readFileSync(join(cache, 'manifest.json'), 'utf8'), readFileSync(join(ROOT, 'release/parameters.json'), 'utf8').replace(/\r\n/g, '\n'));
    readPublicParameters(cache, readParameterManifest());
    const bad = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, prepare, '--cache', rejected], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TEST_BAD_PARAMETER: '1' } });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /UNTRUSTED_PUBLIC_PARAMETERS/);
    assert.deepEqual(readdirSync(rejected), []);
  } finally { rmSync(directory, { recursive: true }); }
});
