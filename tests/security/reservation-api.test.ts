import { afterEach, describe, expect, it, vi } from "vitest";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { publicReservation, reservationPublicInputs, serializeReservationCertificate } from "../../src/lib/domain/reservation-certificate.ts";
import manifest from "../../experiments/private-reservation/manifest.json";
import { ReservationProofService } from "../../src/lib/server/reservation-proof.ts";
import type { ReservationProofRunner } from "../../src/lib/server/proof-worker.ts";
import type { Ledger } from "../../src/lib/domain/ledger.ts";

let ledgers: readonly Ledger[] = [];
afterEach(() => { const closing = ledgers; ledgers = []; for (const ledger of closing) ledger.close(); });
async function setup() {
  const ledger = syntheticLedger(":memory:"); ledgers = [...ledgers, ledger];
  ledger.requestCode("api-a@example.test"); const { token } = ledger.login("api-a@example.test", "123456");
  ledger.requestCode("api-b@example.test"); const other = ledger.login("api-b@example.test", "123456").token;
  const account = ledger.accountForSession(token)!;
  await ledger.activateWallet(account);
  const state = await ledger.transfer(account, { direction: "mb_to_wallet", amount: "1.25" }, "reservation-api-1");
  return { ledger, token, other, account, id: state.transactions[0].id };
}
function request(id: string, token?: string, method = "GET", body: unknown = {}, origin = "http://localhost") {
  return new Request(`http://localhost/api/security/reservations/${id}${method === "POST" ? "/prove" : ""}`, {
    method, headers: { origin, "content-type": "application/json", ...(token ? { cookie: `mb_demo_session=${token}` } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}
const runner: ReservationProofRunner = async (input) => {
  if (input.operation === "reservation_verify") return { valid: true };
  return { certificate: { schema: "mbwb.reservation.certificate.v1", protocol: "ultrahonk-evm-zk", ...publicReservation(input.capture), proof: { circuitDigest: manifest.circuitDigest, verificationKeyDigest: manifest.verificationKeyDigest, publicInputs: reservationPublicInputs(input.capture), proof: Buffer.alloc(manifest.proofBytes).toString("base64") } }, proveMs: 1 };
};
describe("reservation certificate API", () => {
  it("returns only the authenticated operation reference, never the private witness", async () => {
    const f = await setup(); const service = new ReservationProofService(runner); const before = f.ledger.state(f.account);
    const response = await service.handle(request(f.id, f.token), f.ledger);
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    const result = await response.json(); expect(result).toMatchObject({ status: "captured", expected: { operationId: f.id, amountMicros: "1250000", accountId: f.account } });
    expect(JSON.stringify(result)).not.toMatch(/witness|beforeBuckets|Salt|email/);
    expect(f.ledger.state(f.account)).toEqual(before);
  });
  it("denies anonymous access, another account and an unrelated origin before work", async () => {
    const f = await setup(); const service = new ReservationProofService(async () => { throw new Error("worker must not start"); });
    expect((await service.handle(request(f.id), f.ledger)).status).toBe(401);
    expect((await service.handle(request(f.id, f.other), f.ledger)).status).toBe(404);
    expect((await service.handle(request(f.id, f.token, "POST", {}, "https://outside.test"), f.ledger)).status).toBe(403);
  });
  it("publishes only after a separate trusted verification and keeps balances unchanged", async () => {
    const f = await setup(); const before = f.ledger.state(f.account); let operations: readonly string[] = [];
    const service = new ReservationProofService(async (input, signal) => { operations = [...operations, input.operation]; return runner(input, signal); });
    const response = await service.handle(request(f.id, f.token, "POST"), f.ledger);
    expect(response.status).toBe(200); const result = await response.json(); expect(result.status).toBe("ready");
    expect(operations).toEqual(["reservation_prove", "reservation_verify"]);
    expect(result.certificate.endsWith("\n")).toBe(true);
    expect(result.certificate).not.toMatch(/witness|beforeSalt|afterSalt/);
    expect(f.ledger.reservations.read(f.account, f.id)?.certificate).toBe(result.certificate);
    expect(f.ledger.state(f.account)).toEqual(before);
    expect((await service.handle(request(f.id, f.token), f.ledger)).status).toBe(200);
  });
  it("ignores a generator success flag and refuses a rejected certificate", async () => {
    const f = await setup();
    const service = new ReservationProofService(async (input, signal) => input.operation === "reservation_verify" ? { valid: false } : { ...await runner(input, signal) as object, valid: true });
    expect((await service.handle(request(f.id, f.token, "POST"), f.ledger)).status).toBe(409);
    expect(f.ledger.reservations.read(f.account, f.id)?.certificate).toBeNull();
  });
  it.each(["logout", "reset", "amount", "owner", "capture", "cache"])("discards results after %s during an await", async (change) => {
    const f = await setup();
    const service = new ReservationProofService(async (input, signal) => {
      const result = await runner(input, signal);
      if (input.operation === "reservation_verify") {
        if (change === "logout") f.ledger.logout(f.token);
        if (change === "reset") f.ledger.reset(f.account);
        if (change === "amount") f.ledger.db.prepare("UPDATE transfers SET amount_cents=amount_cents+1 WHERE id=?").run(f.id);
        if (change === "owner") f.ledger.db.prepare("UPDATE transfers SET account_id=? WHERE id=?").run(f.ledger.accountForSession(f.other)!, f.id);
        if (change === "capture") f.ledger.db.prepare("DELETE FROM reservation_evidence WHERE transfer_id=?").run(f.id);
        if (change === "cache") f.ledger.db.prepare("UPDATE reservation_evidence SET certificate='changed' WHERE transfer_id=?").run(f.id);
      }
      return result;
    });
    const response = await service.handle(request(f.id, f.token, "POST"), f.ledger);
    expect([401, 404, 409]).toContain(response.status);
    const row = f.ledger.db.prepare("SELECT certificate FROM reservation_evidence WHERE transfer_id=?").get(f.id);
    expect(String(row?.certificate ?? "")).not.toMatch(/mbwb.reservation.certificate/);
  });
  it("AUD-003: cached certificate with different commitments is rejected and never served", async () => {
    const f = await setup();
    const evidence = f.ledger.reservations.read(f.account, f.id)!;
    // Mesmo context/expected, mas outra distribuição válida dos buckets: commitments diferentes.
    const alternate = f.ledger.reservations.capture(
      evidence.capture.context,
      { buckets: ["999000", "1000", "0", "0"], remainders: ["0", "0"] },
      { buckets: ["998875", "1125", "0", "0"], remainders: ["0", "0"] },
    );
    expect(alternate.beforeCommitment).not.toBe(evidence.capture.beforeCommitment);
    expect(alternate.afterCommitment).not.toBe(evidence.capture.afterCommitment);
    const certificate = {
      schema: "mbwb.reservation.certificate.v1" as const,
      protocol: "ultrahonk-evm-zk" as const,
      ...publicReservation(alternate),
      proof: {
        circuitDigest: manifest.circuitDigest,
        verificationKeyDigest: manifest.verificationKeyDigest,
        publicInputs: reservationPublicInputs(alternate),
        proof: Buffer.alloc(manifest.proofBytes).toString("base64"),
      },
    };
    const bytes = serializeReservationCertificate(certificate);
    f.ledger.db.prepare("UPDATE reservation_evidence SET certificate=? WHERE transfer_id=?").run(bytes, f.id);

    const verify = vi.fn(async () => ({ valid: true }));
    const service = new ReservationProofService(verify);
    const response = await service.handle(request(f.id, f.token), f.ledger);
    expect(verify).not.toHaveBeenCalled();
    expect(response.status).toBe(409);
    const body = await response.text();
    expect(body).not.toMatch(/mbwb\.reservation\.certificate/);
    expect(body).not.toContain(alternate.beforeCommitment);
    expect(body).not.toContain(alternate.afterCommitment);
  });
  it("keeps absent evidence neutral and permits later financial status progression", async () => {
    const f = await setup(); const service = new ReservationProofService(runner);
    await f.ledger.advance(f.account, Date.now() + 5000);
    expect((await service.handle(request(f.id, f.token, "POST"), f.ledger)).status).toBe(200);
    f.ledger.db.prepare("DELETE FROM reservation_evidence WHERE transfer_id=?").run(f.id);
    expect(await (await service.handle(request(f.id, f.token), f.ledger)).json()).toEqual({ status: "unavailable" });
  });
  it.each([[null, 400], [[], 400], [{ extra: true }, 400], [{ x: "a".repeat(33000) }, 413]] as const)("rejects body %j with %i", async (body, status) => {
    const f = await setup(); const service = new ReservationProofService(async () => { throw new Error("must not spawn"); });
    expect((await service.handle(request(f.id, f.token, "POST", body), f.ledger)).status).toBe(status);
  });
  it("sanitizes operational failures and rate limits repeated proof generation", async () => {
    const f = await setup(); const service = new ReservationProofService(async () => { throw new Error("private details"); });
    const first = await service.handle(request(f.id, f.token, "POST"), f.ledger);
    expect(first.status).toBe(503); expect(await first.text()).not.toContain("private details");
    await service.handle(request(f.id, f.token, "POST"), f.ledger);
    expect((await service.handle(request(f.id, f.token, "POST"), f.ledger)).status).toBe(429);
  });
});
