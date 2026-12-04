import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixture.mjs';
import { verifyReservation, checkReservationProof } from '../lib/proof.mjs';
import { invalidProofEncoding } from '../../private-ledger-snapshot/lib/verification-error.mjs';
import { TRUST, ROOT, PARAMETER_DIRECTORY, readVerificationKey } from '../lib/artifacts.mjs';
import { publicReservation, reservationPublicInputs, parseReservationCertificateBytes, serializeReservationCertificate, verifyReservationAttestation } from '../../../src/lib/domain/reservation-certificate.ts';

function malformedProof(fill) {
  const f = fixture();
  const certificate = {
    schema: 'mbwb.reservation.certificate.v1', protocol: 'ultrahonk-evm-zk',
    ...publicReservation(f.capture),
    proof: { circuitDigest: TRUST.circuitDigest, verificationKeyDigest: TRUST.verificationKeyDigest, publicInputs: reservationPublicInputs(f.capture), proof: Buffer.alloc(TRUST.proofBytes, fill).toString('base64') },
  };
  const bytes = Buffer.from(serializeReservationCertificate(certificate));
  assert.deepEqual(parseReservationCertificateBytes(bytes, f.expected, TRUST), certificate);
  assert.equal(verifyReservationAttestation(certificate, f.publicKey), true);
  return { ...f, certificate, bytes };
}

for (const fill of [0x00, 0xff]) {
  test(`real SDK rejects valid-length all-${fill.toString(16).padStart(2, '0')} proof as false`, { timeout: 60000 }, async () => {
    const f = malformedProof(fill);
    assert.equal(await verifyReservation(f.certificate, f.expected, f.publicKey), false);
  });
  test(`CLI exits 1, not operational 2, for valid-length all-${fill.toString(16).padStart(2, '0')} proof`, { timeout: 60000 }, () => {
    const directory = mkdtempSync(join(tmpdir(), 'reservation-invalid-proof-'));
    const f = malformedProof(fill);
    try {
      writeFileSync(join(directory, 'certificate.json'), f.bytes);
      writeFileSync(join(directory, 'expected.json'), JSON.stringify(f.expected) + '\n');
      writeFileSync(join(directory, 'public.pem'), f.publicKey.export({ format: 'pem', type: 'spki' }));
      const result = spawnSync(process.execPath, [join(ROOT, 'scripts/cli.mjs'), 'verify', '--certificate', join(directory, 'certificate.json'), '--trusted-public-key', join(directory, 'public.pem'), '--expected', join(directory, 'expected.json')], { encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, MB_RESERVATION_CRS_PATH: PARAMETER_DIRECTORY } });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /INVALID_PROOF/);
    } finally { rmSync(directory, { recursive: true }); }
  });
}

test('unknown SDK/runtime exceptions remain operational and are not converted to proof rejection', async () => {
  const f = malformedProof(0);
  const failure = new Error('RUNTIME_UNAVAILABLE');
  const api = { async circuitVerify() { throw failure; } };
  await assert.rejects(checkReservationProof({ proof: new Uint8Array(Buffer.from(f.certificate.proof.proof, 'base64')), publicInputs: f.certificate.proof.publicInputs }, readVerificationKey(), api), error => error === failure);
});

test('proof-decoding classifier accepts only the two exact pinned SDK errors', () => {
  const pairing = 'Cannot aggregate: incoming pairing points are at infinity (probably uninitialized).';
  const scalar = [
    'Assertion failed: (vec[0] < uint256_t(bb::fr::modulus))',
    `Left   : 0x${'f'.repeat(64)}`,
    'Right  : 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001',
    'Reason : Non-canonical scalar field element: value >= fr::modulus',
  ].join('\n');
  assert.equal(invalidProofEncoding(new Error(pairing)), true);
  assert.equal(invalidProofEncoding(new Error(scalar)), true);
  assert.equal(invalidProofEncoding(new Error(scalar.replace(/\n/g, '\r\n'))), true);

  const nearMatches = [
    `${pairing}\n`,
    ` ${pairing}`,
    pairing.replace('at infinity', 'at Infinity'),
    scalar.replace('Assertion failed:', 'assertion failed:'),
    scalar.replace('Left   :', 'LEFT   :'),
    scalar.replace('0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001', `0x${'0'.repeat(64)}`),
    scalar.replace('Reason : Non-canonical', 'Reason : Noncanonical'),
    scalar.split('\n').slice(0, 3).join('\n'),
    `${scalar} `,
  ];
  for (const message of nearMatches) assert.equal(invalidProofEncoding(new Error(message)), false, message);
  for (const value of [undefined, null, pairing, { message: pairing }, 0]) assert.equal(invalidProofEncoding(value), false);
});
