import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixture.mjs';
import { verifyReservation, checkReservationProof } from '../lib/proof.mjs';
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
