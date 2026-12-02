import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { BridgeError } from "../../src/lib/domain/money.ts";
import { captureLedgerSnapshot } from "../../src/lib/domain/private-snapshot-reader.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mb-snapshot-read-"));
  const path = join(dir, "synthetic.sqlite");
  const ledger = syntheticLedger(path);
  onTestFinished(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  ledger.requestCode("read-only@example.com", 1_000);
  const login = ledger.login("read-only@example.com", "123456", 1_000);
  return { ledger, path, dir, accountId: ledger.accountForSession(login.token, 1_000)! };
}

function expectCode(action: () => unknown, code: string) {
  assert.throws(action, (error: unknown) => error instanceof BridgeError && error.code === code);
}

test("reads the live ledger with its reserved funds without migrations or mutation", async () => {
  const { ledger, path, accountId } = fixture();
  await ledger.activateWallet(accountId);
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1000" }, "reader-snapshot-reserve", 1_000);
  const before = ledger.state(accountId);
  const snapshot = captureLedgerSnapshot(path, accountId);
  assert.deepEqual(snapshot.witness.buckets, ["900000", "100000", "0", "0"]);
  assert.deepEqual(ledger.state(accountId), before);
  assert.equal(JSON.stringify(snapshot).includes("read-only@example.com"), false);
});

test("does not create a missing database or fall back to the default account", () => {
  const { path, dir } = fixture();
  const missing = join(dir, "missing.sqlite");
  expectCode(() => captureLedgerSnapshot(missing, "00000000-0000-4000-8000-000000000000"), "SNAPSHOT_SOURCE_UNAVAILABLE");
  assert.equal(existsSync(missing), false);
  expectCode(() => captureLedgerSnapshot(path, "00000000-0000-4000-8000-000000000000"), "SNAPSHOT_ACCOUNT_NOT_FOUND");
  expectCode(() => captureLedgerSnapshot(path, "' OR 1=1 --"), "INVALID_SNAPSHOT_TARGET");
});

test("refuses non-simulated or unsupported sources without changing their contents", () => {
  const { dir } = fixture();
  const path = join(dir, "not-a-demo.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE ledger_mode(id INTEGER PRIMARY KEY, mode TEXT); INSERT INTO ledger_mode VALUES(1, 'privy')");
  db.close();
  expectCode(() => captureLedgerSnapshot(path, "00000000-0000-4000-8000-000000000000"), "SNAPSHOT_SIMULATED_ONLY");
  const check = new DatabaseSync(path, { readOnly: true });
  const row = check.prepare("SELECT mode FROM ledger_mode WHERE id=1").get();
  assert.ok(row);
  assert.equal(row.mode, "privy");
  check.close();
  const unsupported = join(dir, "unsupported.sqlite");
  const empty = new DatabaseSync(unsupported); empty.close();
  expectCode(() => captureLedgerSnapshot(unsupported, "00000000-0000-4000-8000-000000000000"), "SNAPSHOT_SOURCE_UNAVAILABLE");
});

test("rejects a corrupt initial total rather than exporting a misleading opening", () => {
  const { ledger, path, accountId } = fixture();
  ledger.db.prepare("UPDATE accounts SET initial_micros = 1 WHERE id = ?").run(accountId);
  expectCode(() => captureLedgerSnapshot(path, accountId), "INVALID_PRIVATE_SNAPSHOT");
});
