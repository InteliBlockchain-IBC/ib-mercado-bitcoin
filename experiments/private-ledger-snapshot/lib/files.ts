import { constants, openSync, closeSync, lstatSync, fstatSync, readSync, writeFileSync, mkdirSync, linkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export function readBytes(path: string, maximumBytes: number): Buffer {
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

export function writeJsonExclusive(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.zk-write-${randomUUID()}.tmp`);
  let created = false;
  try {
    try {
      const fd = openSync(temporary, "wx", 0o600);
      created = true;
      try {
        writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      } finally {
        closeSync(fd);
      }
      // Publica o arquivo completo sem substituir um destino que já exista.
      linkSync(temporary, path);
    } finally {
      if (created) unlinkSync(temporary);
    }
  } catch {
    throw new Error("PROOF_OUTPUT_EXISTS_OR_UNWRITABLE: escolha um destino novo e gravável.");
  }
}

export function createPrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch {
    throw new Error("PROOF_OUTPUT_EXISTS_OR_UNWRITABLE: escolha um diretório novo e gravável.");
  }
}
