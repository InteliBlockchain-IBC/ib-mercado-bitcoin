import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { createReservationCapture, reservationExpected } from '../../../src/lib/domain/reservation-certificate.ts';

export function fixture(direction = 0, operationId = '30000000-0000-4000-8000-000000000003') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const context = ['mbwb.reservation.context.v1', '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', operationId, 'simulated', '11155111', '0x1111111111111111111111111111111111111111', null, null, null, '10', '100000', direction, '1700000000000', '1570010'];
  const before = { buckets: ['100','5','50','2'], remainders: ['3','7'] };
  const after = { buckets: direction === 0 ? ['90','15','50','2'] : ['100','5','40','12'], remainders: ['3','7'] };
  const signer = bytes => ({ keyId: createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest('hex'), signature: sign(null, bytes, privateKey).toString('base64') });
  const capture = createReservationCapture(context, before, after, signer);
  return { capture, publicKey, privateKey, signer, expected: reservationExpected(context) };
}
