import { openSync, closeSync, lstatSync, fstatSync, readSync, writeFileSync, constants } from 'node:fs';

export const IPC_MAX_BYTES = 65536;
export class InputError extends Error {}
export class FileError extends Error {}

export function readInputFile(path, limit) {
  let fd;
  try {
    if (!lstatSync(path).isFile()) throw new Error('not a regular file');
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a regular file');
    if (stat.size > limit) throw new InputError('INPUT_TOO_LARGE');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length <= limit) {
      const count = readSync(fd, bytes, length, limit + 1 - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new InputError('INPUT_TOO_LARGE');
    return bytes.subarray(0, length);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new FileError('INPUT_FILE_UNAVAILABLE');
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function strictUtf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new InputError('INVALID_UTF8'); }
}

export async function readIpc(stream = process.stdin) {
  let length = 0;
  const chunks = [];
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > IPC_MAX_BYTES) throw new InputError('IPC_TOO_LARGE');
    chunks.push(chunk);
  }
  try { return JSON.parse(strictUtf8(Buffer.concat(chunks, length))); }
  catch (error) { throw new InputError(error instanceof InputError ? error.message : 'INVALID_IPC_JSON'); }
}

export function writeIpc(value, fd = 3) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  if (bytes.length > IPC_MAX_BYTES) throw new InputError('IPC_TOO_LARGE');
  writeFileSync(fd, bytes);
}
