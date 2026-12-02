import { proveReservation, verifyReservation } from '../lib/proof.mjs';
import { readIpc, writeIpc } from '../lib/io.mjs';

try {
  const input = await readIpc();
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_WORK_REQUEST');
  if (input.operation === 'reservation_prove' && Object.keys(input).sort().join(',') === 'capture,operation') {
    const started = performance.now();
    const certificate = await proveReservation(input.capture);
    writeIpc({ certificate, proveMs: performance.now() - started });
  } else if (input.operation === 'reservation_verify' && Object.keys(input).sort().join(',') === 'certificate,expected,operation,publicKey') {
    if (typeof input.publicKey !== 'string' || Buffer.byteLength(input.publicKey) > 16384) throw new Error('INVALID_PUBLIC_KEY');
    const valid = await verifyReservation(input.certificate, input.expected, input.publicKey);
    writeIpc({ valid });
  } else throw new Error('INVALID_WORK_REQUEST');
} catch (error) {
  console.error(error instanceof Error ? error.message.split(':')[0] : 'RESERVATION_WORKER_FAILED');
  process.exitCode = 2;
}
