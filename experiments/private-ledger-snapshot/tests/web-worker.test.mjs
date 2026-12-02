import { syntheticLedger } from "../../../tests/helpers/synthetic-ledger.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../../../src/lib/domain/ledger.ts";
import { SnapshotProofService } from "../../../src/lib/server/snapshot-proof.ts";
import { runProofWorker } from "../../../src/lib/server/proof-worker.ts";

function post(path, token, body = {}) {
  return new Request(`http://localhost/api/security/snapshot${path}`, {
    method: "POST", headers: { origin: "http://localhost", "content-type": "application/json", cookie: `mb_demo_session=${token}` },
    body: JSON.stringify(body),
  });
}

test("a jornada web prova a conta aberta, verifica em outro processo e recusa um byte alterado", { timeout: 120_000 }, async () => {
  const ledger = syntheticLedger(":memory:");
  try {
    ledger.requestCode("web-proof@example.test");
    const { token } = ledger.login("web-proof@example.test", "123456");
    const accountId = ledger.accountForSession(token);
    await ledger.activateWallet(accountId);
    await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "125.50" }, "web-proof");
    const before = ledger.state(accountId);
    const service = new SnapshotProofService();
    const captured = await service.handle(post("", token), ledger);
    assert.equal(captured.status, 200);
    const { expected } = await captured.json();
    const retained = structuredClone(expected);
    const generated = await service.handle(post("/prove", token, { snapshotId: expected.snapshotId }), ledger);
    assert.equal(generated.status, 200, await generated.clone().text());
    const { proof, proofBytes } = await generated.json();
    assert.equal(proofBytes, 8768);
    assert.equal(JSON.stringify(proof).includes("witness"), false);
    const valid = await service.handle(post("/verify", token, { proof, expected: retained }), ledger);
    assert.equal(valid.status, 200);
    assert.equal((await valid.json()).valid, true);
    const bytes = Buffer.from(proof.proof, "base64");
    bytes[0] ^= 1;
    const rejected = await service.handle(post("/verify", token, { proof: { ...proof, proof: bytes.toString("base64") }, expected: retained }), ledger);
    assert.equal(rejected.status, 200);
    assert.equal((await rejected.json()).valid, false);
    assert.deepEqual(ledger.state(accountId), before);
  } finally { ledger.close(); }
});

test("abortar o pedido interrompe o worker e não produz resultado positivo", async () => {
  const controller = new AbortController();
  const work = runProofWorker({ operation: "verify", proof: {}, expected: {} }, controller.signal);
  controller.abort();
  await assert.rejects(work, (error) => error.code === "PROOF_UNAVAILABLE");
});
