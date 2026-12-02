import { trustedPublicKey } from '../lib/public-key.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseReservationCertificateBytes, parseReservationExpected, verifyReservationAttestation, RESERVATION_CERTIFICATE_MAX_BYTES } from '../../../src/lib/domain/reservation-certificate.ts';
import { TRUST, PARAMETER_DIRECTORY } from '../lib/artifacts.mjs';
import { readInputFile, strictUtf8, InputError, FileError, IPC_MAX_BYTES } from '../lib/io.mjs';

function options(args) {
  if (args.length !== 7 || args[0] !== 'verify') throw new FileError('USAGE: verify --certificate FILE --trusted-public-key FILE --expected FILE');
  const entries = [];
  for (let i = 1; i < args.length; i += 2) {
    if (!['--certificate', '--trusted-public-key', '--expected'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new FileError('INVALID_OPTIONS');
    entries.push([args[i], args[i + 1]]);
  }
  const parsed = Object.fromEntries(entries);
  if (Object.keys(parsed).length !== 3) throw new FileError('INVALID_OPTIONS');
  return parsed;
}
function expectedFile(path) {
  const text = strictUtf8(readInputFile(path, 4096));
  try {
    const expected = parseReservationExpected(JSON.parse(text));
    if (text !== JSON.stringify(expected) && text !== JSON.stringify(expected) + '\n') throw new Error('canonical');
    return expected;
  } catch { throw new InputError('INVALID_EXPECTED'); }
}
function trustedKeyFile(path) {
  const pem = strictUtf8(readInputFile(path, 16384));
  try {
    return trustedPublicKey(pem);
  } catch { throw new InputError('INVALID_TRUSTED_PUBLIC_KEY'); }
}
function independentlyVerify(certificate, expected, key) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify({ operation: 'reservation_verify', certificate, expected, publicKey: key.export({ type: 'spki', format: 'pem' }) }));
    if (bytes.length > IPC_MAX_BYTES) return reject(new InputError('IPC_TOO_LARGE'));
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    const worker = fileURLToPath(new URL('./web-worker.mjs', import.meta.url));
    const child = spawn(process.execPath, [worker], { env: { ...env, MB_RESERVATION_CRS_PATH: PARAMETER_DIRECTORY }, stdio: ['pipe', 'ignore', 'ignore', 'pipe'], windowsHide: true });
    let length = 0;
    const chunks = [];
    let failure;
    const timer = setTimeout(() => { failure = new Error('VERIFIER_TIMEOUT'); child.kill('SIGKILL'); }, 60000);
    child.stdio[3].on('data', chunk => {
      length += chunk.length;
      if (length > IPC_MAX_BYTES) { failure = new Error('IPC_TOO_LARGE'); child.kill('SIGKILL'); }
      else chunks.push(chunk);
    });
    child.on('error', error => { failure = error; });
    child.stdin.on('error', error => { failure ??= error; });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) return reject(new Error('VERIFIER_UNAVAILABLE'));
      try {
        const result = JSON.parse(strictUtf8(Buffer.concat(chunks, length)));
        if (Object.keys(result).join(',') !== 'valid' || typeof result.valid !== 'boolean') throw new Error('result');
        resolve(result.valid);
      } catch { reject(new Error('INVALID_VERIFIER_RESPONSE')); }
    });
    child.stdin.end(bytes);
  });
}

try {
  const args = options(process.argv.slice(2));
  const expected = expectedFile(args['--expected']);
  const key = trustedKeyFile(args['--trusted-public-key']);
  const bytes = readInputFile(args['--certificate'], RESERVATION_CERTIFICATE_MAX_BYTES);
  let certificate;
  try { certificate = parseReservationCertificateBytes(bytes, expected, TRUST); }
  catch { throw new InputError('INVALID_CERTIFICATE'); }
  if (!verifyReservationAttestation(certificate, key)) throw new InputError('INVALID_ATTESTATION');
  if (!await independentlyVerify(certificate, expected, key)) throw new InputError('INVALID_PROOF');
  console.log('Reservation certificate verified against the separately trusted key and expected operation.');
} catch (error) {
  process.exitCode = error instanceof InputError ? 1 : 2;
  console.error(error instanceof Error ? error.message.split(':')[0] : 'VERIFIER_UNAVAILABLE');
}
