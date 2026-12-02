import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, openSync, closeSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readInputFile, strictUtf8, readIpc, writeIpc, InputError, FileError, IPC_MAX_BYTES } from '../lib/io.mjs';
import { spawnSync } from 'node:child_process';

test('bounded file reads distinguish unreadable paths from consumed invalid bytes at the exact limit', () => {
  const directory = mkdtempSync(join(tmpdir(), 'reservation-io-'));
  const path = join(directory, 'data');
  try {
    assert.throws(() => readInputFile(path, 32), FileError);
    assert.throws(() => readInputFile(directory, 32), FileError);
    writeFileSync(path, Buffer.alloc(32, 1));
    assert.equal(readInputFile(path, 32).length, 32);
    writeFileSync(path, Buffer.alloc(33, 1));
    assert.throws(() => readInputFile(path, 32), InputError);
    writeFileSync(path, '');
    assert.equal(readInputFile(path, 32).length, 0);
    assert.equal(strictUtf8(Buffer.from('valid')), 'valid');
    assert.throws(() => strictUtf8(Buffer.of(0xff)), InputError);
  } finally { rmSync(directory, { recursive: true }); }
});

test('POSIX symlink input is rejected rather than followed', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'reservation-symlink-'));
  try {
    const target = join(directory, 'certificate.json');
    const link = join(directory, 'link.json');
    writeFileSync(target, '{}');
    symlinkSync(target, link);
    assert.throws(() => readInputFile(link, 32), FileError);
    assert.equal(readInputFile(target, 32).toString(), '{}');
  } finally { rmSync(directory, { recursive: true }); }
});

test('POSIX FIFO input is rejected without waiting for a writer', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'reservation-fifo-'));
  const fifo = join(directory, 'certificate.fifo');
  try {
    const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 1000 });
    assert.equal(created.status, 0, created.stderr);
    const reader = new URL('../lib/io.mjs', import.meta.url).href;
    const source = `import { readInputFile, FileError } from ${JSON.stringify(reader)};
try { readInputFile(${JSON.stringify(fifo)}, 57344); process.exitCode = 3; }
catch (error) { process.exitCode = error instanceof FileError ? 0 : 4; }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8', timeout: 1500 });
    assert.equal(result.error, undefined, 'FIFO read blocked until the watchdog killed its child');
    assert.equal(result.status, 0, result.stderr);
  } finally { rmSync(directory, { recursive: true }); }
});

test('IPC accepts 64KiB including the wrapper and rejects its first excessive byte', async () => {
  const prefix = '{"value":"', suffix = '"}\n';
  const exact = prefix + 'x'.repeat(IPC_MAX_BYTES - prefix.length - suffix.length) + suffix;
  assert.equal(Buffer.byteLength(exact), IPC_MAX_BYTES);
  assert.equal((await readIpc(Readable.from([Buffer.from(exact)]))).value.length, IPC_MAX_BYTES - prefix.length - suffix.length);
  await assert.rejects(readIpc(Readable.from([Buffer.from(exact), Buffer.of(0x20)])), /IPC_TOO_LARGE/);
  await assert.rejects(readIpc(Readable.from([Buffer.from('{')])), /INVALID_IPC_JSON/);
  await assert.rejects(readIpc(Readable.from([Buffer.of(0xff)])), /INVALID_UTF8/);
  const directory = mkdtempSync(join(tmpdir(), 'reservation-output-'));
  const path = join(directory, 'result');
  const fd = openSync(path, 'w');
  try {
    writeIpc({ value: 'x'.repeat(IPC_MAX_BYTES - prefix.length - suffix.length) }, fd);
    assert.equal(readFileSync(path).length, IPC_MAX_BYTES);
    assert.throws(() => writeIpc({ value: 'x'.repeat(IPC_MAX_BYTES - prefix.length - suffix.length + 1) }, fd), /IPC_TOO_LARGE/);
    assert.equal(readFileSync(path).length, IPC_MAX_BYTES);
  } finally { closeSync(fd); rmSync(directory, { recursive: true }); }
});
