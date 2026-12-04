import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, cpSync, copyFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixture.mjs';
import { serializeReservationCertificate } from '../../../src/lib/domain/reservation-certificate.ts';
import { ROOT, PARAMETER_DIRECTORY } from '../lib/artifacts.mjs';

const worker = join(ROOT, 'scripts/web-worker.mjs');
const cli = join(ROOT, 'scripts/cli.mjs');
let directory, f, certificate, canonical;
function runWorker(input, env = {}) {
  return spawnSync(process.execPath, [worker], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 65536, env: { PATH: process.env.PATH, MB_RESERVATION_CRS_PATH: PARAMETER_DIRECTORY, ...env } });
}
function run(args = [], env = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 65000, maxBuffer: 65536, env: { PATH: process.env.PATH, MB_RESERVATION_CRS_PATH: PARAMETER_DIRECTORY, ...env } });
}
function args(cert = 'certificate.json', key = 'public.pem', expected = 'expected.json') {
  return ['verify', '--certificate', join(directory, cert), '--trusted-public-key', join(directory, key), '--expected', join(directory, expected)];
}

before(() => {
  directory = mkdtempSync(join(tmpdir(), 'reservation-cli-'));
  f = fixture();
  const generated = runWorker({ operation: 'reservation_prove', capture: f.capture });
  assert.equal(generated.status, 0, generated.stderr);
  assert.ok(generated.output[3].length <= 65536);
  const result = JSON.parse(generated.output[3]);
  assert.deepEqual(Object.keys(result), ['certificate', 'proveMs']);
  assert.ok(result.proveMs > 0 && result.proveMs < 60000);
  certificate = result.certificate;
  canonical = serializeReservationCertificate(certificate);
  assert.ok(Buffer.byteLength(canonical) <= 57344);
  assert.equal(canonical.includes('beforeBuckets'), false);
  assert.equal(canonical.includes(f.capture.witness.beforeSalt), false);
  writeFileSync(join(directory, 'certificate.json'), canonical);
  writeFileSync(join(directory, 'expected.json'), JSON.stringify(f.expected) + '\n');
  writeFileSync(join(directory, 'public.pem'), f.publicKey.export({ type: 'spki', format: 'pem' }));
});
after(() => rmSync(directory, { recursive: true, force: true }));

test('isolated worker and CLI verify genuine signed proof using only public files', () => {
  const verified = runWorker({ operation: 'reservation_verify', certificate, expected: f.expected, publicKey: readFileSync(join(directory, 'public.pem'), 'utf8') });
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.output[3]), { valid: true });
  const result = run(args(), { HOME: join(directory, 'empty-home'), MB_RESERVATION_SIGNING_KEY_PATH: '/must-not-read', MB_RESERVATION_VERIFY_KEY_PATH: '/must-not-read' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /verified/);
  writeFileSync(join(directory, 'crlf.pem'), readFileSync(join(directory, 'public.pem'), 'utf8').replace(/\n/g, '\r\n'));
  assert.equal(run(args('certificate.json', 'crlf.pem')).status, 0);
});

test('portable verifier works from a minimal public-only CRLF distribution in a path with spaces', () => {
  const portable = join(directory, 'public checkout with spaces');
  const repo = resolve(ROOT, '../..');
  const files = [
    'experiments/private-reservation/manifest.json',
    'experiments/private-reservation/circuit/Nargo.toml',
    'experiments/private-reservation/circuit/src/main.nr',
    'experiments/private-ledger-snapshot/lib/runtime.mjs',
    'experiments/private-ledger-snapshot/lib/verification-error.mjs',
    'experiments/private-ledger-snapshot/package.json',
    'experiments/private-ledger-snapshot/package-lock.json',
    'src/lib/domain/reservation-certificate.ts',
    'src/lib/domain/reservation-types.ts',
  ];
  for (const path of files) {
    mkdirSync(dirname(join(portable, path)), { recursive: true });
    copyFileSync(join(repo, path), join(portable, path));
  }
  for (const folder of ['lib', 'scripts', 'release']) cpSync(join(ROOT, folder), join(portable, 'experiments/private-reservation', folder), { recursive: true });
  for (const path of ['circuit/Nargo.toml', 'circuit/src/main.nr', 'release/circuit.json', 'release/verification-key.json', 'release/parameters.json']) {
    const destination = join(portable, 'experiments/private-reservation', path);
    writeFileSync(destination, readFileSync(destination, 'utf8').replace(/\r?\n/g, '\r\n'));
  }
  // Reuse only the already-installed, lock-pinned SDK; no server modules or DB.
  symlinkSync(resolve(ROOT, '../private-ledger-snapshot/node_modules'), join(portable, 'experiments/private-ledger-snapshot/node_modules'), 'junction');
  const result = spawnSync(process.execPath, [join(portable, 'experiments/private-reservation/scripts/cli.mjs'), ...args()], {
    cwd: portable, encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH, HOME: join(portable, 'empty-home'), MB_RESERVATION_CRS_PATH: PARAMETER_DIRECTORY },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /verified/);
  unlinkSync(join(portable, 'experiments/private-ledger-snapshot/node_modules'));
  const missingSdk = spawnSync(process.execPath, [join(portable, 'experiments/private-reservation/scripts/cli.mjs'), ...args()], {
    cwd: portable, encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH, MB_RESERVATION_CRS_PATH: PARAMETER_DIRECTORY },
  });
  assert.equal(missingSdk.status, 2, 'An optional SDK missing from the public checkout is an operational error, not cryptographic rejection');
});

test('CLI exit 1 for malformed or ambiguous bytes, extra fields, mismatch, signature and proof tampering', () => {
  const malformed = [
    '\ufeff' + canonical, canonical + '\n', canonical.trimEnd(), ' ' + canonical,
    canonical.replace('"schema":', '"schema":"mbwb.reservation.certificate.v1","schema":'),
    canonical.replace('{"schema":', '{"extra":0,"schema":'),
    JSON.stringify({ protocol: certificate.protocol, schema: certificate.schema, ...Object.fromEntries(Object.entries(certificate).filter(([key]) => !['schema','protocol'].includes(key))) }) + '\n',
    canonical + '{}', Buffer.from([0xff,0xfe]), Buffer.alloc(57345, 0x20),
  ];
  for (const bytes of malformed) {
    writeFileSync(join(directory, 'invalid.json'), bytes);
    assert.equal(run(args('invalid.json')).status, 1, `invalid wire accepted: ${String(bytes).slice(0, 80)}`);
  }
  const signature = Buffer.from(certificate.signature, 'base64'); signature[0] ^= 1;
  writeFileSync(join(directory, 'invalid.json'), serializeReservationCertificate({ ...certificate, signature: signature.toString('base64') }));
  assert.equal(run(args('invalid.json')).status, 1);
  const raw = Buffer.from(certificate.proof.proof, 'base64'); raw[100] ^= 1;
  writeFileSync(join(directory, 'invalid.json'), serializeReservationCertificate({ ...certificate, proof: { ...certificate.proof, proof: raw.toString('base64') } }));
  assert.equal(run(args('invalid.json')).status, 1);
  writeFileSync(join(directory, 'different-expected.json'), JSON.stringify({ ...f.expected, operationId: '40000000-0000-4000-8000-000000000004' }));
  assert.equal(run(args('certificate.json', 'public.pem', 'different-expected.json')).status, 1);
  const second = fixture();
  writeFileSync(join(directory, 'different.pem'), second.publicKey.export({ type: 'spki', format: 'pem' }));
  assert.equal(run(args('certificate.json', 'different.pem')).status, 1);
});

test('CLI separates absent/unreadable files and options (2) from malformed/oversized files (1)', () => {
  assert.equal(run().status, 2);
  assert.equal(run(['verify']).status, 2);
  assert.equal(run(args('absent.json')).status, 2);
  assert.equal(run(args('certificate.json', 'absent.pem')).status, 2);
  assert.equal(run(args('certificate.json', 'public.pem', 'absent.json')).status, 2);
  mkdirSync(join(directory, 'not-a-file'));
  assert.equal(run(args('not-a-file')).status, 2);
  writeFileSync(join(directory, 'oversized-expected.json'), Buffer.alloc(4097, 0x20));
  assert.equal(run(args('certificate.json', 'public.pem', 'oversized-expected.json')).status, 1);
  writeFileSync(join(directory, 'oversized.pem'), Buffer.alloc(16385, 0x20));
  assert.equal(run(args('certificate.json', 'oversized.pem')).status, 1);
  writeFileSync(join(directory, 'malformed.pem'), 'invalid public key');
  assert.equal(run(args('certificate.json', 'malformed.pem')).status, 1);
  writeFileSync(join(directory, 'malformed-expected.json'), '{"direction":0}');
  assert.equal(run(args('certificate.json', 'public.pem', 'malformed-expected.json')).status, 1);
  writeFileSync(join(directory, 'private.pem'), f.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.equal(run(args('certificate.json', 'private.pem')).status, 1, 'CLI must require a public SPKI PEM, not derive it from a private key');
});

test('CLI operational CRS errors exit 2; an invalid signature still exits 1 before initialization', () => {
  const empty = join(directory, 'empty-cache'); mkdirSync(empty);
  assert.equal(run(args(), { MB_RESERVATION_CRS_PATH: empty }).status, 2);
  const signature = Buffer.from(certificate.signature, 'base64'); signature[0] ^= 1;
  writeFileSync(join(directory, 'bad-signature.json'), serializeReservationCertificate({ ...certificate, signature: signature.toString('base64') }));
  assert.equal(run(args('bad-signature.json'), { MB_RESERVATION_CRS_PATH: empty }).status, 1);
});

test('worker rejects invalid operation, malformed JSON, extra target controls and excessive IPC', () => {
  assert.equal(runWorker('not JSON').status, 2);
  assert.equal(runWorker({ operation: 'unknown' }).status, 2);
  assert.equal(runWorker({ operation: 'reservation_prove', capture: f.capture, verifierTarget: 'evm-no-zk' }).status, 2);
  assert.equal(runWorker(' '.repeat(65537)).status, 2);
});
