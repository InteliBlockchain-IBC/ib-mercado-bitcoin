import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syntheticLedger } from '../../../tests/helpers/synthetic-ledger.ts';
import { ReservationProofService } from '../../../src/lib/server/reservation-proof.ts';
import { serializeReservationCertificate } from '../../../src/lib/domain/reservation-certificate.ts';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

test('real service publishes a proof with fractional worker timing and rejects a forged cached proof', { timeout: 60000 }, async () => {
  const ledger = syntheticLedger(':memory:');
  try {
    ledger.requestCode('runtime-reservation@example.test');
    const { token } = ledger.login('runtime-reservation@example.test', '123456');
    const account = ledger.accountForSession(token);
    await ledger.activateWallet(account);
    const state = await ledger.transfer(account, { direction: 'mb_to_wallet', amount: '1.25' }, 'runtime-reservation');
    const id = state.transactions[0].id;
    const service = new ReservationProofService();
    const headers = { cookie: `mb_demo_session=${token}`, 'content-type': 'application/json' };
    const before = ledger.state(account);
    const result = await service.handle(new Request(`http://localhost/api/security/reservations/${id}/prove`, { method: 'POST', headers, body: '{}' }), ledger);
    assert.equal(result.status, 200, await result.clone().text());
    const ready = await result.json();
    assert.equal(ready.status, 'ready');
    assert.equal(Buffer.from(JSON.parse(ready.certificate).proof.proof, 'base64').length, 8768);
    assert.deepEqual(ledger.state(account), before);
    const configured = process.env.MB_RESERVATION_CRS_PATH;
    try {
      process.env.MB_RESERVATION_CRS_PATH = join(tmpdir(), `missing-public-parameters-${randomUUID()}`);
      const unavailable = await service.handle(new Request(`http://localhost/api/security/reservations/${id}`, { headers }), ledger);
      assert.equal(unavailable.status, 503, 'HTTP verification must respect the explicitly configured parameter cache');
    } finally {
      if (configured === undefined) delete process.env.MB_RESERVATION_CRS_PATH;
      else process.env.MB_RESERVATION_CRS_PATH = configured;
    }
    const certificate = JSON.parse(ready.certificate);
    const forged = { ...certificate, proof: { ...certificate.proof, proof: Buffer.alloc(8768).toString('base64') } };
    ledger.db.prepare('UPDATE reservation_evidence SET certificate=? WHERE transfer_id=?').run(serializeReservationCertificate(forged), id);
    const rejected = await service.handle(new Request(`http://localhost/api/security/reservations/${id}`, { headers }), ledger);
    assert.equal(rejected.status, 409, await rejected.clone().text());
    assert.deepEqual(ledger.state(account), before);
  } finally { ledger.close(); }
});
