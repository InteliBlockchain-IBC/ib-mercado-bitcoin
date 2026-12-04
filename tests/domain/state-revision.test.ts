import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { dropStateRevisionTriggers, stateRevision } from "../../src/lib/domain/state-revision.ts";

function login(ledger: Ledger, email = "state-revision@example.test") {
  ledger.requestCode(email, 1_000);
  const result = ledger.login(email, "123456", 1_000);
  return { ...result, accountId: ledger.accountForSession(result.token, 1_000)! };
}

function fixture() {
  const ledger = syntheticLedger(":memory:");
  onTestFinished(() => ledger.close());
  const account = login(ledger);
  return { ledger, ...account };
}

function revision(ledger: Ledger, accountId: string): string {
  const snapshot = ledger.state(accountId).snapshot;
  assert.ok(snapshot, "conta autenticada deve expor snapshot");
  assert.equal(snapshot.accountId, accountId);
  return snapshot.revision;
}

function assertAdvances(before: string, after: string): void {
  assert.match(after, /^(0|[1-9]\d*)$/);
  assert.ok(BigInt(after) > BigInt(before), `revisão deveria avançar: ${before} -> ${after}`);
}

test("estado anônimo não expõe snapshot e leitura repetida não consome revisão", () => {
  const { ledger, accountId } = fixture();
  assert.equal(ledger.state(null).snapshot, null);
  assert.equal(ledger.state(null).sessionId, null);

  const first = ledger.state(accountId);
  assert.deepEqual(first.snapshot, { accountId, revision: "0" });
  assert.equal(first.sessionId, null);
  const stored = ledger.db.prepare("SELECT state_revision FROM accounts WHERE id = ?").get(accountId) as { state_revision: number };
  assert.equal(String(stored.state_revision), first.snapshot!.revision);

  assert.deepEqual(ledger.state(accountId), first);
  assert.deepEqual(ledger.state(accountId), first);
  assert.equal(revision(ledger, accountId), "0");
});

test("wallet, saldo, rede, transferência e liquidação avançam a revisão", async () => {
  const { ledger, accountId } = fixture();

  let before = revision(ledger, accountId);
  await ledger.activateWallet(accountId);
  assertAdvances(before, revision(ledger, accountId));

  before = revision(ledger, accountId);
  ledger.db.prepare("UPDATE accounts SET custodial_cents = custodial_cents - 1, wallet_cents = wallet_cents + 1 WHERE id = ?").run(accountId);
  assertAdvances(before, revision(ledger, accountId));

  before = revision(ledger, accountId);
  ledger.setNetwork(accountId, 1);
  assertAdvances(before, revision(ledger, accountId));
  ledger.setNetwork(accountId, 11155111);

  before = revision(ledger, accountId);
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1.00" }, "revision-transfer-0001", 2_000);
  assertAdvances(before, revision(ledger, accountId));

  const afterTransfer = revision(ledger, accountId);
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1.00" }, "revision-transfer-0001", 2_001);
  assert.equal(revision(ledger, accountId), afterTransfer, "replay idempotente é leitura e não consome revisão");

  before = revision(ledger, accountId);
  const settled = await ledger.advance(accountId, 4_000);
  assertAdvances(before, revision(ledger, accountId));
  assert.equal(settled.transactions[0].status, "confirmed");
  assert.equal(settled.snapshot!.accountId, accountId);
});

test("reset avança a revisão mesmo sem transferências", () => {
  const { ledger, accountId } = fixture();
  const before = revision(ledger, accountId);
  const state = ledger.reset(accountId);
  assert.equal(state.transactions.length, 0);
  assertAdvances(before, state.snapshot!.revision);
  assert.equal(revision(ledger, accountId), state.snapshot!.revision);
});

test("ativação e rede repetidas sem mudança não avançam a revisão", async () => {
  const { ledger, accountId } = fixture();
  const first = await ledger.activateWallet(accountId);
  const second = await ledger.activateWallet(accountId);
  assert.deepEqual(second, first);

  ledger.setNetwork(accountId, 11155111);
  assert.equal(revision(ledger, accountId), first.snapshot!.revision);
});

test("revisão persistida rejeita REAL e aborta overflow no incremento", () => {
  const { ledger, accountId } = fixture();
  assert.throws(
    () => ledger.db.prepare("UPDATE accounts SET state_revision = 1.5 WHERE id = ?").run(accountId),
    /CHECK/,
  );
  ledger.db.prepare("UPDATE accounts SET state_revision = ? WHERE id = ?").run(9223372036854775807n, accountId);
  assert.equal(revision(ledger, accountId), "9223372036854775807");
  assert.throws(() => ledger.setNetwork(accountId, 1), /CHECK/);
  assert.equal(revision(ledger, accountId), "9223372036854775807");
});

test("rollback não consome nem regride a revisão", () => {
  const { ledger, accountId } = fixture();
  const before = revision(ledger, accountId);
  ledger.db.exec("BEGIN IMMEDIATE");
  try {
    ledger.db.prepare("UPDATE accounts SET wallet_cents = wallet_cents + 1 WHERE id = ?").run(accountId);
    assertAdvances(before, revision(ledger, accountId));
  } finally {
    ledger.db.exec("ROLLBACK");
  }
  assert.equal(revision(ledger, accountId), before);
  assert.equal(ledger.state(accountId).balances.walletAvailable, "0.00");
});

test("reinício preserva a revisão e não a consome", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-revision-restart-"));
  const path = join(dir, "ledger.sqlite");
  let ledger: Ledger | null = syntheticLedger(path);
  const current = (): Ledger => {
    assert.ok(ledger);
    return ledger;
  };
  try {
    const { accountId } = login(current());
    await current().activateWallet(accountId);
    await current().transfer(accountId, { direction: "mb_to_wallet", amount: "12.34" }, "revision-restart-0001", 2_000);
    const before = revision(current(), accountId);

    current().close();
    ledger = null;
    ledger = syntheticLedger(path);

    assert.equal(revision(current(), accountId), before);
    const settled = await current().advance(accountId, 4_000);
    assertAdvances(before, settled.snapshot!.revision);
  } finally {
    ledger?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reparo de migração com mudança pública avança a revisão na reabertura", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-revision-repair-"));
  const path = join(dir, "ledger.sqlite");
  let ledger: Ledger | null = syntheticLedger(path);
  const current = (): Ledger => {
    assert.ok(ledger);
    return ledger;
  };
  try {
    const { accountId } = login(current());
    await current().activateWallet(accountId);
    await current().transfer(accountId, { direction: "mb_to_wallet", amount: "1.00" }, "revision-repair-0001", 2_000);
    const transferId = current().state(accountId).transactions[0].id;
    const txHash = `0x${"ab".repeat(32)}`;
    current().db.prepare(`UPDATE transfers SET direction = 'wallet_to_mb', status = 'submitted',
      tx_hash = ?, user_op_hash = ? WHERE id = ?`)
      .run(txHash, `0x${"cd".repeat(32)}`, transferId);
    const before = revision(current(), accountId);
    assert.equal(current().state(accountId).transactions[0].txHash, txHash);

    current().close();
    ledger = null;
    ledger = syntheticLedger(path);

    const repaired = current().state(accountId);
    assert.equal(repaired.transactions[0].txHash, null);
    assertAdvances(before, repaired.snapshot!.revision);
  } finally {
    ledger?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const LEGACY_ACCOUNT = "11111111-1111-4111-8111-111111111111";

/** Banco anterior à revisão: sem `owner_address`/`state_revision` e com transfers fora do shape atual. */
function createLegacyDatabase(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        wallet_address TEXT,
        connected_chain INTEGER NOT NULL DEFAULT 11155111,
        custodial_cents INTEGER NOT NULL DEFAULT 1000000 CHECK(custodial_cents >= 0),
        custodial_remainder INTEGER NOT NULL DEFAULT 0 CHECK(custodial_remainder BETWEEN 0 AND 9999),
        wallet_cents INTEGER NOT NULL DEFAULT 0 CHECK(wallet_cents >= 0),
        wallet_remainder INTEGER NOT NULL DEFAULT 0 CHECK(wallet_remainder BETWEEN 0 AND 9999),
        custodial_reserved INTEGER NOT NULL DEFAULT 0 CHECK(custodial_reserved >= 0),
        wallet_reserved INTEGER NOT NULL DEFAULT 0 CHECK(wallet_reserved >= 0),
        initial_micros INTEGER NOT NULL DEFAULT 10000000000
      );
      CREATE TABLE transfers (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        direction TEXT NOT NULL CHECK(direction IN ('mb_to_wallet', 'wallet_to_mb')),
        amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
        status TEXT NOT NULL CHECK(status IN ('processing', 'submitted', 'unknown', 'confirmed', 'failed')),
        outcome TEXT NOT NULL CHECK(outcome IN ('confirmed', 'failed', 'timeout')),
        simulation_id TEXT NOT NULL UNIQUE,
        hash TEXT UNIQUE,
        failure_reason TEXT,
        created_at INTEGER NOT NULL,
        settles_at INTEGER NOT NULL,
        settled_at INTEGER,
        idempotency_key TEXT NOT NULL,
        tx_hash TEXT,
        wallet_address TEXT,
        from_address TEXT,
        to_address TEXT,
        amount_units INTEGER CHECK(amount_units IS NULL OR amount_units > 0),
        submitted_at INTEGER,
        signed_payload TEXT,
        broadcast_attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(account_id, idempotency_key)
      );
    `);
    db.prepare(`INSERT INTO accounts(id, email, wallet_address, custodial_cents, custodial_reserved, initial_micros)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      LEGACY_ACCOUNT,
      "legacy@example.test",
      `0x${"12".repeat(20)}`,
      999_000n,
      1_000n,
      10_000_000_000n,
    );
    db.prepare(`INSERT INTO transfers(id, account_id, direction, amount_cents, status, outcome, simulation_id,
        created_at, settles_at, settled_at, idempotency_key, broadcast_attempts)
      VALUES (?, ?, 'mb_to_wallet', ?, 'confirmed', 'confirmed', 'sim_legacy', ?, ?, ?, 'legacy-key-0001', 0)`).run(
      "legacy-transfer",
      LEGACY_ACCOUNT,
      1_000n,
      1_000n,
      3_000n,
      3_000n,
    );
  } finally {
    db.close();
  }
}

test("banco legado migra, preserva dados e instala os gatilhos ao final", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-revision-legacy-"));
  const path = join(dir, "legacy.sqlite");
  try {
    createLegacyDatabase(path);
    const ledger = syntheticLedger(path);
    try {
      const state = ledger.state(LEGACY_ACCOUNT);
      assert.deepEqual(state.snapshot, { accountId: LEGACY_ACCOUNT, revision: "0" });
      assert.equal(state.user?.email, "legacy@example.test");
      assert.equal(state.transactions.length, 1);
      assert.equal(state.transactions[0].id, "legacy-transfer");
      assert.equal(state.transactions[0].status, "confirmed");

      const columns = ledger.db.prepare("PRAGMA table_info(accounts)").all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const revisionColumn = columns.find(({ name }) => name === "state_revision");
      assert.equal(revisionColumn?.type, "INTEGER");
      assert.equal(revisionColumn?.notnull, 1);
      assert.equal(revisionColumn?.dflt_value, "0");

      const updated = ledger.setNetwork(LEGACY_ACCOUNT, 1);
      assert.equal(updated.snapshot!.revision, "1");
      assert.equal(revision(ledger, LEGACY_ACCOUNT), "1");
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mudanças de uma conta não avançam a revisão de outra", async () => {
  const ledger = syntheticLedger(":memory:");
  onTestFinished(() => ledger.close());
  const a = login(ledger, "revision-a@example.test");
  const b = login(ledger, "revision-b@example.test");
  const beforeB = revision(ledger, b.accountId);

  await ledger.activateWallet(a.accountId);
  await ledger.transfer(a.accountId, { direction: "mb_to_wallet", amount: "1.00" }, "revision-other-0001", 2_000);
  ledger.reset(a.accountId);
  ledger.setNetwork(a.accountId, 1);

  assert.equal(revision(ledger, b.accountId), beforeB);
  assertAdvances("0", revision(ledger, a.accountId));
});

test("owner and broadcast no-op updates do not advance the snapshot", async () => {
  const { ledger, accountId } = fixture();
  ledger.linkWallet(accountId, `0x${"11".repeat(20)}`, `0x${"22".repeat(20)}`);
  const beforeOwner = revision(ledger, accountId);
  ledger.db.prepare("UPDATE accounts SET owner_address=owner_address WHERE id=?").run(accountId);
  assert.equal(revision(ledger, accountId), beforeOwner);
  await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1.00" }, "revision-broadcast-noop", 2_000);
  const beforeBroadcast = revision(ledger, accountId);
  ledger.db.prepare("UPDATE transfers SET broadcast_state=broadcast_state WHERE account_id=?").run(accountId);
  assert.equal(revision(ledger, accountId), beforeBroadcast);
});

test("migration snapshot comparison preserves SQLite integer precision on reopening", () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-revision-precision-"));
  const path = join(dir, "ledger.sqlite");
  let ledger: Ledger | undefined;
  try {
    ledger = syntheticLedger(path);
    const { accountId } = login(ledger);
    ledger.db.prepare("UPDATE accounts SET custodial_cents=?, initial_micros=? WHERE id=?")
      .run(922_337_203_685_477n, 9_223_372_036_854_770_000n, accountId);
    const before = ledger.state(accountId);
    ledger.close(); ledger = undefined;
    ledger = syntheticLedger(path);
    assert.deepEqual(ledger.state(accountId), before);
  } finally { ledger?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("schema reconstruction advances an already published revision even without a later repair", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mb-revision-rebuild-"));
  const path = join(dir, "ledger.sqlite");
  let ledger: Ledger | undefined;
  try {
    ledger = syntheticLedger(path);
    const { accountId } = login(ledger);
    await ledger.activateWallet(accountId);
    await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1.00" }, "revision-rebuild", 2_000);
    const before = ledger.state(accountId);
    dropStateRevisionTriggers(ledger.db);
    ledger.db.exec("ALTER TABLE transfers DROP COLUMN broadcast_budget_known");
    ledger.close(); ledger = undefined;
    ledger = syntheticLedger(path);
    const after = ledger.state(accountId);
    assertAdvances(before.snapshot!.revision, after.snapshot!.revision);
    assert.deepEqual({ ...after, snapshot: before.snapshot }, before);
  } finally { ledger?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("revision parsing refuses corrupt wire-like values instead of coercing them", () => {
  assert.equal(stateRevision(0), "0");
  assert.equal(stateRevision(7), "7");
  assert.equal(stateRevision(7n), "7");
  for (const value of [null, undefined, "7", -1, -1n, 1.5, Infinity, NaN, {}, 9223372036854775808n, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => stateRevision(value), (error: unknown) => error instanceof Error && "code" in error && error.code === "INVALID_STATE_REVISION");
  }
});
