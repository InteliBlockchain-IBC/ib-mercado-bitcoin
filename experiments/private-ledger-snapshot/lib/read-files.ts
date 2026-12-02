import { constants, openSync, closeSync, lstatSync, fstatSync, readSync } from "node:fs";

export function readBytes(path: string, maximumBytes: number, options: { readonly private?: boolean } = {}): Buffer {
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile()) throw new Error();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd, { bigint: true });
    const after = lstatSync(path, { bigint: true });
    if (!stat.isFile() || !after.isFile() || stat.size > BigInt(maximumBytes)
      || before.dev !== stat.dev || before.ino !== stat.ino
      || after.dev !== stat.dev || after.ino !== stat.ino) throw new Error();
    if (options.private && process.platform !== "win32" && (stat.mode & 0o077n) !== 0n) throw new Error();
    const bytes = Buffer.alloc(maximumBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maximumBytes) throw new Error();
    return bytes.subarray(0, length);
  } catch {
    throw new Error("INVALID_PROOF_FILE: arquivo ausente, inválido ou acima do limite.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readJson(path: string, maximumBytes: number): unknown {
  try {
    return JSON.parse(readBytes(path, maximumBytes).toString("utf8"));
  } catch {
    throw new Error("INVALID_PROOF_FILE: arquivo ausente, inválido ou acima do limite.");
  }
}

