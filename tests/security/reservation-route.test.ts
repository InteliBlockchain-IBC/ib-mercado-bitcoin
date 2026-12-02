import { it, expect } from "vitest";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import type { Ledger } from "../../src/lib/domain/ledger.ts";

it("routes reservation reads and body validation through the authenticated service", async () => {
  const ledger = syntheticLedger(":memory:");
  const shared = globalThis as typeof globalThis & { mbBridgeLedger?: Ledger };
  const original = shared.mbBridgeLedger; shared.mbBridgeLedger = ledger;
  try {
    ledger.requestCode("route-reservation@example.test"); const { token } = ledger.login("route-reservation@example.test", "123456");
    const account = ledger.accountForSession(token)!; await ledger.activateWallet(account);
    const state = await ledger.transfer(account, { direction: "mb_to_wallet", amount: "2" }, "route-reservation");
    const id = state.transactions[0].id;
    const { GET, POST } = await import("../../src/app/api/[...path]/route.ts");
    const headers = { cookie: `mb_demo_session=${token}`, "content-type": "application/json" };
    const read = await GET(new Request(`http://localhost/api/security/reservations/${id}`, { headers }));
    expect(read.status).toBe(200); expect((await read.json()).status).toBe("captured");
    const bad = await POST(new Request(`http://localhost/api/security/reservations/${id}/prove`, { method: "POST", headers, body: '{"accountId":"not accepted"}' }));
    expect(bad.status).toBe(400);
  } finally {
    if (original) shared.mbBridgeLedger = original; else delete shared.mbBridgeLedger;
    ledger.close();
  }
});
