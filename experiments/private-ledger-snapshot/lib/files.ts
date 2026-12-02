import { openSync, closeSync, lstatSync, fstatSync, writeFileSync, mkdirSync, linkSync, unlinkSync, statSync, realpathSync, fsyncSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

export { readBytes, readJson } from "./read-files.ts";

/** Publicação exclusiva exige uma pasta protegida; no Windows, vale a ACL herdada. */
export function writeBytesExclusive(path: string, value: string | Uint8Array): void {
  let temporary: string | undefined;
  let fd: number | undefined;
  let identity: { dev: bigint; ino: bigint } | undefined;
  try {
    const parent = realpathSync(dirname(path));
    if (process.platform !== "win32") {
      for (let directory = parent; ; directory = dirname(directory)) {
        const stat = statSync(directory);
        if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) throw new Error();
        if (directory === dirname(directory)) break;
      }
    }
    temporary = join(parent, `.zk-write-${randomUUID()}.tmp`);
    fd = openSync(temporary, "wx", 0o600);
    identity = fstatSync(fd, { bigint: true });
    writeFileSync(fd, value);
    fsyncSync(fd);
    const staged = lstatSync(temporary, { bigint: true });
    if (!staged.isFile() || staged.dev !== identity.dev || staged.ino !== identity.ino) throw new Error();
    linkSync(temporary, path);
    const installed = lstatSync(path, { bigint: true });
    if (!installed.isFile() || installed.dev !== identity.dev || installed.ino !== identity.ino) throw new Error();
  } catch {
    throw new Error("PROOF_OUTPUT_EXISTS_OR_UNWRITABLE: escolha um destino novo em uma pasta protegida.");
  } finally {
    try {
      if (temporary && identity) {
        const current = lstatSync(temporary, { bigint: true });
        if (current.dev === identity.dev && current.ino === identity.ino) unlinkSync(temporary);
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

export function writeJsonExclusive(path: string, value: unknown): void {
  writeBytesExclusive(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function createPrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch {
    throw new Error("PROOF_OUTPUT_EXISTS_OR_UNWRITABLE: escolha um diretório novo e gravável.");
  }
}
