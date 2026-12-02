import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { createPrivateProof, PRIVATE_PROOF_BYTES } from "../../src/lib/domain/private-proof.ts";
import { expectedPublicInputs, publicSnapshot } from "../../src/lib/domain/private-snapshot.ts";
import { SnapshotProofService } from "../../src/lib/server/snapshot-proof.ts";
import manifest from "../../experiments/private-ledger-snapshot/manifest.json";
import { simulatedWalletProvider } from "../../src/lib/wallet/wallet-provider.ts";

let ledgers: readonly Ledger[] = [];
afterEach(() => { for (const ledger of ledgers) ledger.close(); ledgers = []; });
function setup() {
  const ledger = syntheticLedger(":memory:");
  ledgers = [...ledgers, ledger];
  const login = (email: string) => {
    ledger.requestCode(email);
    return ledger.login(email, "123456").token;
  };
  const token = login("proof-a@example.test");
  const other = login("proof-b@example.test");
  return { ledger, token, other };
}
function request(path: string, token?: string, body: unknown = {}, origin = "http://localhost") {
  return new Request(`http://localhost/api/security/snapshot${path}`, {
    method: "POST", headers: { "content-type": "application/json", origin, ...(token ? { cookie: `mb_demo_session=${token}` } : {}) },
    body: JSON.stringify(body),
  });
}
const fakeProofRunner: ConstructorParameters<typeof SnapshotProofService>[0] = async (input) => {
  if (input.operation === "verify") return { valid: false };
  const expected = publicSnapshot(input.snapshot);
  return { proof: createPrivateProof({ proof: new Uint8Array(PRIVATE_PROOF_BYTES), publicInputs: expectedPublicInputs(expected) }, expected, manifest), proveMs: 10, proofBytes: PRIVATE_PROOF_BYTES };
};

describe("API ZK da conta atual", () => {
  it("exige sessão e origem local antes de capturar ou gerar", async () => {
    const { ledger, token } = setup();
    const service = new SnapshotProofService(fakeProofRunner);
    expect((await service.handle(request(""), ledger)).status).toBe(401);
    expect((await service.handle(request("", token, {}, "https://outside.example"), ledger)).status).toBe(403);
  });

  it("recusa modo Privy sem chamar a toolchain", async () => {
    const ledger = syntheticLedger(":memory:", {
      mode: "privy",
      activate: simulatedWalletProvider.activate,
      route: simulatedWalletProvider.route,
      submit: simulatedWalletProvider.submit,
      observe: simulatedWalletProvider.observe,
      signatureRequest: simulatedWalletProvider.signatureRequest,
    });
    ledgers = [...ledgers, ledger];
    ledger.requestCode("privy-proof@example.test");
    const { token } = ledger.login("privy-proof@example.test", "123456");
    const service = new SnapshotProofService(async () => { throw new Error("não deve executar"); });
    expect((await service.handle(request("", token), ledger)).status).toBe(403);
  });

  it("revalida a sessão depois da leitura assíncrona do corpo", async () => {
    const { ledger, token } = setup();
    const service = new SnapshotProofService(fakeProofRunner);
    const pending = service.handle(request("", token), ledger);
    ledger.logout(token);
    expect((await pending).status).toBe(401);
  });

  it("retém só o witness no servidor e captura a conta autenticada sem alterar saldos", async () => {
    const { ledger, token } = setup();
    const id = ledger.accountForSession(token)!;
    await ledger.activateWallet(id);
    await ledger.transfer(id, { direction: "mb_to_wallet", amount: "125.50" }, "snapshot-ui");
    const before = ledger.state(id);
    let received: unknown;
    const service = new SnapshotProofService(async (input, signal) => { received = input; return fakeProofRunner(input, signal); });
    const prepared = await service.handle(request("", token), ledger);
    expect(prepared.status).toBe(200);
    expect(prepared.headers.get("cache-control")).toBe("no-store");
    const { expected, capturedAt } = await prepared.json();
    expect(capturedAt).toEqual(expect.any(String));
    expect(expected).toMatchObject({ totalMicros: "10000000000" });
    expect(JSON.stringify(expected)).not.toMatch(/witness|buckets|salt|email/);
    const response = await service.handle(request("/prove", token, { snapshotId: expected.snapshotId }), ledger);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.proofBytes).toBe(PRIVATE_PROOF_BYTES);
    expect(result).not.toHaveProperty("snapshot");
    expect(received).toMatchObject({ operation: "prove", snapshot: { witness: { buckets: ["987450", "12550", "0", "0"] } } });
    expect(ledger.state(id)).toEqual(before);
  });

  it("não aceita escolher conta, caminho, snapshot de outra sessão ou replay", async () => {
    const { ledger, token, other } = setup();
    const service = new SnapshotProofService(fakeProofRunner);
    expect((await service.handle(request("", token, { accountId: ledger.accountForSession(other) }), ledger)).status).toBe(400);
    const { expected } = await (await service.handle(request("", token), ledger)).json();
    expect((await service.handle(request("/prove", other, { snapshotId: expected.snapshotId }), ledger)).status).toBe(404);
    expect((await service.handle(request("/prove", token, { snapshotId: expected.snapshotId }), ledger)).status).toBe(200);
    expect((await service.handle(request("/prove", token, { snapshotId: expected.snapshotId }), ledger)).status).toBe(404);
  });

  it("não transfere o witness para outra sessão da mesma conta", async () => {
    const { ledger, token } = setup();
    const service = new SnapshotProofService(fakeProofRunner);
    const { expected } = await (await service.handle(request("", token), ledger)).json();
    ledger.requestCode("proof-a@example.test");
    const otherSession = ledger.login("proof-a@example.test", "123456").token;
    expect((await service.handle(request("/prove", otherSession, { snapshotId: expected.snapshotId }), ledger)).status).toBe(404);
  });

  it("expira o witness e limita capturas por conta", async () => {
    const { ledger, token } = setup();
    let now = Date.now();
    const service = new SnapshotProofService(fakeProofRunner, () => now);
    const { expected } = await (await service.handle(request("", token), ledger)).json();
    now += 5 * 60_000 + 1;
    expect((await service.handle(request("/prove", token, { snapshotId: expected.snapshotId }), ledger)).status).toBe(404);
    expect((await service.handle(request("", token), ledger)).status).toBe(200);
    expect((await service.handle(request("", token), ledger)).status).toBe(200);
    expect((await service.handle(request("", token), ledger)).status).toBe(429);
  });

  it("não devolve resultado após logout durante a geração", async () => {
    const { ledger, token } = setup();
    const service = new SnapshotProofService(async (input, signal) => {
      ledger.logout(token);
      return fakeProofRunner(input, signal);
    });
    const { expected } = await (await service.handle(request("", token), ledger)).json();
    expect((await service.handle(request("/prove", token, { snapshotId: expected.snapshotId }), ledger)).status).toBe(401);
  });

  it("impõe concorrência global e distingue erro operacional de prova recusada", async () => {
    const { ledger, token, other } = setup();
    const { promise: blocker, resolve: release } = Promise.withResolvers<void>();
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
    const service = new SnapshotProofService(async () => { markEntered(); await blocker; throw new Error("private worker details"); });
    const a = await (await service.handle(request("", token), ledger)).json();
    const b = await (await service.handle(request("", other), ledger)).json();
    const running = service.handle(request("/prove", token, { snapshotId: a.expected.snapshotId }), ledger);
    await entered;
    expect((await service.handle(request("/prove", other, { snapshotId: b.expected.snapshotId }), ledger)).status).toBe(429);
    release();
    const response = await running;
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private worker details");
  });

  it("valida corpo limitado e usa resultado real do verificador sem aceitar campos extras", async () => {
    const { ledger, token } = setup();
    const service = new SnapshotProofService(fakeProofRunner);
    const { expected } = await (await service.handle(request("", token), ledger)).json();
    const { proof } = await (await service.handle(request("/prove", token, { snapshotId: expected.snapshotId }), ledger)).json();
    const verified = await service.handle(request("/verify", token, { proof, expected }), ledger);
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ valid: false, checkedAt: expect.any(String) });
    expect((await service.handle(request("/verify", token, { proof, expected, witness: {} }), ledger)).status).toBe(400);
    expect((await service.handle(request("/verify", token, { proof: "x".repeat(40_000), expected }), ledger)).status).toBe(413);
  });
});
