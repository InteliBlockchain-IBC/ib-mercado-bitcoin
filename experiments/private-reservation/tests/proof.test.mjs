import test from 'node:test';
import assert from 'node:assert/strict';
import { proveReservation, verifyReservation, generateReservationProof, checkReservationProof } from '../lib/proof.mjs';
import { fixture } from './fixture.mjs';
import { createOfflineRuntime, executeCircuit, loadBackendClasses } from '../../private-ledger-snapshot/lib/runtime.mjs';
import { readPinnedCircuit, readVerificationKey, readParameterManifest, PARAMETER_DIRECTORY, TRUST } from '../lib/artifacts.mjs';
import { createReservationCapture, publicReservation, reservationPublicInputs, reservationExpected, reservationNoirInputs, serializeReservationCertificate } from '../../../src/lib/domain/reservation-certificate.ts';
import { networkIsAvailable, withoutNetwork } from './network.mjs';

test('real ZK proves the signed reservation and rejects tampered proof/expected/key', { timeout: 60000 }, async () => {
  const { capture, publicKey, expected } = fixture();
  const cert = await proveReservation(capture);
  assert.equal(cert.proof.publicInputs.length, 100);
  assert.equal(await verifyReservation(cert, expected, publicKey), true);
  const damaged = structuredClone(cert);
  const bytes = Buffer.from(damaged.proof.proof, 'base64');
  bytes[100] ^= 1;
  damaged.proof.proof = bytes.toString('base64');
  assert.equal(await verifyReservation(damaged, expected, publicKey), false);
  assert.equal(await verifyReservation(cert, { ...expected, operationId: '40000000-0000-4000-8000-000000000004' }, publicKey), false);
  assert.equal(await verifyReservation(cert, expected, fixture().publicKey), false);
});

test('real pinned verifier rejects an alteration of each of the 100 public Fields', { timeout: 60000 }, async t => {
  const { capture } = fixture(1);
  const certificate = await proveReservation(capture);
  const proof = new Uint8Array(Buffer.from(certificate.proof.proof, 'base64'));
  assert.equal(proof.length, TRUST.proofBytes);
  assert.ok(proof.length <= 32768);
  const certificateBytes = Buffer.byteLength(serializeReservationCertificate(certificate));
  assert.ok(certificateBytes <= 57344);
  assert.ok(Buffer.byteLength(JSON.stringify({ certificate, proveMs: 60000 })) + 1 <= 65536);
  assert.ok(Buffer.byteLength(JSON.stringify({ operation: 'reservation_verify', certificate, expected: reservationExpected(capture.context), publicKey: 'x'.repeat(16384) })) <= 65536);
  await networkIsAvailable();
  const { value, attempts } = await withoutNetwork(t, async () => {
    const api = await createOfflineRuntime(PARAMETER_DIRECTORY, readParameterManifest());
    try {
      const key = readVerificationKey();
      assert.equal(await checkReservationProof({ proof, publicInputs: certificate.proof.publicInputs }, key, api), true);
      for (let index = 0; index < 100; index++) {
        const publicInputs = certificate.proof.publicInputs.map((input, i) => i === index ? `0x${(BigInt(input) + 1n).toString(16).padStart(64, '0')}` : input);
        assert.equal(await checkReservationProof({ proof, publicInputs }, key, api), false, `Field ${index} was not bound`);
      }
      return true;
    } finally { await api.destroy(); }
  });
  assert.equal(value, true);
  assert.deepEqual(attempts, []);
  t.diagnostic(`proofBytes=${proof.length} certificateBytes=${certificateBytes}`);
});

test('genuine certificate B with the same value and signing key is rejected for retained operation A', { timeout: 60000 }, async () => {
  const a = fixture();
  const context = a.capture.context.map((item, i) => i === 3 ? '40000000-0000-4000-8000-000000000004' : item);
  const w = a.capture.witness;
  const b = createReservationCapture(context, { buckets: w.beforeBuckets, remainders: w.beforeRemainders }, { buckets: w.afterBuckets, remainders: w.afterRemainders }, a.signer);
  const certificateB = await proveReservation(b);
  assert.equal(await verifyReservation(certificateB, reservationExpected(b.context), a.publicKey), true);
  assert.equal(await verifyReservation(certificateB, a.expected, a.publicKey), false);
});

test('signature and expected rejection happens before any backend allocation', async t => {
  const compile = t.mock.method(WebAssembly, 'compile', () => { throw new Error('backend should not run'); });
  const f = fixture();
  const signature = Buffer.from(f.capture.signature, 'base64');
  signature[0] ^= 1;
  const wire = { schema: 'mbwb.reservation.certificate.v1', protocol: 'ultrahonk-evm-zk', ...publicReservation(f.capture), proof: { circuitDigest: TRUST.circuitDigest, verificationKeyDigest: TRUST.verificationKeyDigest, publicInputs: reservationPublicInputs(f.capture), proof: Buffer.alloc(TRUST.proofBytes).toString('base64') } };
  assert.equal(await verifyReservation({ ...wire, signature: signature.toString('base64') }, f.expected, f.publicKey), false);
  assert.equal(await verifyReservation(wire, { ...f.expected, operationId: '40000000-0000-4000-8000-000000000004' }, f.publicKey), false);
  assert.equal(await verifyReservation(wire, f.expected, f.privateKey), false);
  assert.equal(compile.mock.callCount(), 0);
});

test('both SDK adapter calls always set verifierTarget evm, ignoring external target', async t => {
  const { UltraHonkBackend, UltraHonkVerifierBackend } = await loadBackendClasses();
  let generated = 0, checked = 0;
  t.mock.method(UltraHonkBackend.prototype, 'generateProof', async (witness, options) => {
    assert.deepEqual(options, { verifierTarget: 'evm' });
    assert.equal(Object.isFrozen(options), true);
    generated++;
    return { publicInputs: [], proof: new Uint8Array() };
  });
  t.mock.method(UltraHonkVerifierBackend.prototype, 'verifyProof', async (proof, options) => {
    assert.deepEqual(options, { verifierTarget: 'evm' });
    assert.equal(Object.isFrozen(options), true);
    checked++;
    return true;
  });
  const circuit = readPinnedCircuit();
  await generateReservationProof(circuit, new Uint8Array(), {}, { verifierTarget: 'evm-no-zk' });
  await checkReservationProof({ proof: new Uint8Array(), publicInputs: [], verifierTarget: 'evm-no-zk' }, new Uint8Array(), {}, { verifierTarget: 'evm-no-zk' });
  assert.equal(generated, 1);
  assert.equal(checked, 1);
});

test('out-of-Noir-type witnesses fail preprocessing separately from semantic Noir assertions', async () => {
  const f = fixture();
  const input = reservationNoirInputs(f.capture);
  const circuit = readPinnedCircuit();
  await assert.rejects(executeCircuit(circuit, { ...input, before_buckets: ['18446744073709551616', ...input.before_buckets.slice(1)] }), /specified type:[\s\S]*width: 64/);
  await assert.rejects(executeCircuit(circuit, { ...input, before_remainders: ['65536', input.before_remainders[1]] }), /specified type:[\s\S]*width: 16/);
});
