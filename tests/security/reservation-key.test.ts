import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, openSync, chmodSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { childEnvironment } from "../../src/lib/server/child-environment.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof NodeFs>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});
let folders: readonly string[] = [];
const paths = () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-reservation-key-")); folders = [...folders, dir];
  return { privatePath: join(dir, "issuer.private.pem"), publicPath: join(dir, "issuer.public.pem") };
};
afterEach(() => { const closing = folders; folders = []; for (const path of closing) rmSync(path, { recursive: true, force: true }); });
const load = async () => ({
  ...await import("../../src/lib/server/reservation-key.ts"),
  ...await import("../../src/lib/server/reservation-key-files.ts"),
});
describe("reservation issuer keys", () => {
  it("loads runtime signing without importing CLI filesystem writers", async () => {
    const p = paths();
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(p.privatePath, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(p.publicPath, pair.publicKey.export({ type: "spki", format: "pem" }));
    vi.resetModules();
    vi.doMock("../../experiments/private-ledger-snapshot/lib/files.ts", () => {
      throw new Error("CLI_FILES_IMPORTED_BY_RUNTIME");
    });
    try {
      const api = await import("../../src/lib/server/reservation-key.ts");
      const keys = api.loadReservationKeys({ MB_RESERVATION_SIGNING_KEY_PATH: p.privatePath, MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath });
      if (!keys.sign || !keys.publicKey) throw new Error("Issuer keys unavailable");
      const message = Buffer.from("runtime without key administration");
      const signed = keys.sign(message);
      expect(verify(null, message, keys.publicKey, Buffer.from(signed.signature, "base64"))).toBe(true);
    } finally {
      vi.doUnmock("../../experiments/private-ledger-snapshot/lib/files.ts");
      vi.resetModules();
    }
  });
  it("loads an explicit Ed25519 pair and signs bytes the public key verifies", async () => {
    const api = await load(); const p = paths();
    api.createReservationKeyFiles(p.privatePath, p.publicPath);
    const keys = api.loadReservationKeys({ MB_RESERVATION_SIGNING_KEY_PATH: p.privatePath, MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath });
    expect(keys.sign).toBeTypeOf("function");
    if (!keys.sign || !keys.publicKey) throw new Error("Issuer keys unavailable");
    const message = Buffer.from("reservation capture"); const signed = keys.sign(message);
    expect(verify(null, message, keys.publicKey, Buffer.from(signed.signature, "base64"))).toBe(true);
    expect(signed.keyId).toBe(keys.keyId);
  });
  it("keeps verification available when the private key is absent or mismatched", async () => {
    const api = await load(); const p = paths(); api.createReservationKeyFiles(p.privatePath, p.publicPath);
    const other = paths(); api.createReservationKeyFiles(other.privatePath, other.publicPath);
    const keys = api.loadReservationKeys({ MB_RESERVATION_SIGNING_KEY_PATH: other.privatePath, MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath });
    expect(keys.sign).toBeNull(); expect(keys.publicKey?.asymmetricKeyType).toBe("ed25519");
    expect(api.loadReservationKeys({ MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath }).sign).toBeNull();
    expect(api.loadReservationKeys({}).publicKey).toBeNull();
  });
  it("never replaces an existing key and can complete an interrupted public export", async () => {
    const api = await load(); const p = paths();
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(p.privatePath, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const original = readFileSync(p.privatePath);
    api.exportReservationPublicKey(p.privatePath, p.publicPath);
    api.exportReservationPublicKey(p.privatePath, p.publicPath);
    expect(() => api.createReservationKeyFiles(p.privatePath, p.publicPath)).toThrow();
    expect(readFileSync(p.privatePath)).toEqual(original);
    expect(() => api.exportReservationPublicKey(p.privatePath, p.privatePath)).toThrow();
  });
  it("preserves both destinations on collision and rejects symlink key files", async () => {
    const api = await load(); const p = paths(); writeFileSync(p.publicPath, "existing");
    expect(() => api.createReservationKeyFiles(p.privatePath, p.publicPath)).toThrow();
    expect(readFileSync(p.publicPath, "utf8")).toBe("existing");
    const other = paths(); api.createReservationKeyFiles(other.privatePath, other.publicPath);
    const linked = join(other.privatePath + ".link"); symlinkSync(other.publicPath, linked);
    expect(api.loadReservationKeys({ MB_RESERVATION_VERIFY_KEY_PATH: linked }).publicKey).toBeNull();
  });
  it("rejects private PEM material in a supposed public export", async () => {
    const api = await load(); const p = paths(); api.createReservationKeyFiles(p.privatePath, p.publicPath);
    const secret = readFileSync(p.privatePath);
    writeFileSync(p.publicPath, secret);
    expect(() => api.exportReservationPublicKey(p.privatePath, p.publicPath)).toThrow();
    expect(readFileSync(p.privatePath)).toEqual(secret);
    expect(api.loadReservationKeys({ MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath }).publicKey).toBeNull();
  });
  it("rejects two destination paths resolving to the same private file", async () => {
    const api = await load(); const p = paths();
    const dir = join(p.privatePath, "..");
    const alias = `${dir}-alias`; folders = [...folders, alias];
    symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
    expect(() => api.createReservationKeyFiles(p.privatePath, join(alias, "issuer.private.pem"))).toThrow();
  });
  it.skipIf(process.platform === "win32")("checks private permissions on the descriptor actually read", async () => {
    const api = await load(); const p = paths(); api.createReservationKeyFiles(p.privatePath, p.publicPath);
    const nativeOpen = vi.mocked(openSync).getMockImplementation()!;
    vi.mocked(openSync).mockImplementationOnce((...args) => {
      // First open reads public material; alter permissions before the subsequent private read.
      chmodSync(p.privatePath, 0o644);
      return nativeOpen(...args);
    });
    const keys = api.loadReservationKeys({ MB_RESERVATION_SIGNING_KEY_PATH: p.privatePath, MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath });
    expect(keys.sign).toBeNull();
    chmodSync(p.privatePath, 0o600);
    vi.mocked(openSync).mockImplementationOnce((...args) => nativeOpen(...args));
    vi.mocked(openSync).mockImplementationOnce((...args) => { chmodSync(p.privatePath, 0o644); return nativeOpen(...args); });
    expect(api.loadReservationKeys({ MB_RESERVATION_SIGNING_KEY_PATH: p.privatePath, MB_RESERVATION_VERIFY_KEY_PATH: p.publicPath }).sign).toBeNull();
  });
  it("binds a fresh database in a new directory and rejects private material as public input", async () => {
    const api = await load(); const p = paths(); api.createReservationKeyFiles(p.privatePath, p.publicPath);
    const run = (publicPath: string, name: string) => spawnSync(process.execPath, ["scripts/security/reservation-key.mjs", "bind", "--database", join(p.privatePath, "..", name, "bridge.sqlite"), "--public", publicPath, "--mode", "simulated"], { env: { ...childEnvironment(), NODE_ENV: "test" }, encoding: "utf8" });
    expect(run(p.publicPath, "new database directory").status).toBe(0);
    expect(run(p.privatePath, "private-is-not-public").status).toBe(2);
  });
});
