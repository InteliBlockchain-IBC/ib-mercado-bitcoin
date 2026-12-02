import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { BridgeError } from "../../src/lib/domain/money.ts";

const address = (pair: string) => `0x${pair.repeat(20)}`;
const SMART_A = address("a1");
const OWNER_A = address("b2");
const SMART_B = address("c3");
const OWNER_B = address("d4");
const SMART_C = address("e5");
const OWNER_C = address("f6");
const NOW = 1_000;

function login(ledger: Ledger, email: string) {
  ledger.requestCode(email, NOW);
  const result = ledger.login(email, "123456", NOW);
  return { token: result.token, accountId: ledger.accountForSession(result.token, NOW)! };
}

function fixture() {
  const ledger = syntheticLedger(":memory:");
  onTestFinished(() => ledger.close());
  const account = login(ledger, "link@example.com");
  return { ledger, ...account };
}

function storedLink(ledger: Ledger, accountId: string) {
  return ledger.db.prepare("SELECT wallet_address, owner_address FROM accounts WHERE id = ?")
    .get(accountId) as { wallet_address: string | null; owner_address: string | null };
}

function expectCode(action: () => unknown, code: string, status = 409) {
  assert.throws(action, (error: unknown) => error instanceof BridgeError && error.code === code && error.status === status);
}

test("linkWallet é idempotente para o mesmo par sem diferenciar maiúsculas", () => {
  const { ledger, accountId } = fixture();
  const first = ledger.linkWallet(accountId, SMART_A, OWNER_A);
  const again = ledger.linkWallet(accountId, SMART_A.toUpperCase().replace("0X", "0x"), OWNER_A.toUpperCase().replace("0X", "0x"));
  assert.deepEqual(again, first);
  const stored = storedLink(ledger, accountId);
  assert.equal(stored.wallet_address?.toLowerCase(), SMART_A);
  assert.equal(stored.owner_address?.toLowerCase(), OWNER_A);
});

test("vínculo completo é imutável mesmo sem saldo e preserva os dados", () => {
  const { ledger, accountId } = fixture();
  ledger.linkWallet(accountId, SMART_A, OWNER_A);
  ledger.db.prepare("UPDATE accounts SET custodial_cents = 0 WHERE id = ?").run(accountId);

  expectCode(() => ledger.linkWallet(accountId, SMART_B, OWNER_B), "WALLET_LINK_IMMUTABLE");
  expectCode(() => ledger.linkWallet(accountId, SMART_A, OWNER_B), "WALLET_LINK_IMMUTABLE");

  const stored = storedLink(ledger, accountId);
  assert.equal(stored.wallet_address?.toLowerCase(), SMART_A);
  assert.equal(stored.owner_address?.toLowerCase(), OWNER_A);
});

test("legado parcial só completa a EOA dona para o mesmo endereço operacional", () => {
  const { ledger, accountId } = fixture();
  ledger.linkWallet(accountId, SMART_A, OWNER_A);
  ledger.db.prepare("UPDATE accounts SET owner_address = NULL WHERE id = ?").run(accountId);

  const completed = ledger.linkWallet(accountId, SMART_A, OWNER_B);
  assert.equal(completed.wallet.address?.toLowerCase(), SMART_A);
  assert.equal(storedLink(ledger, accountId).owner_address?.toLowerCase(), OWNER_B);

  ledger.db.prepare("UPDATE accounts SET owner_address = NULL WHERE id = ?").run(accountId);
  expectCode(() => ledger.linkWallet(accountId, SMART_B, OWNER_C), "WALLET_LINK_IMMUTABLE");
  const stored = storedLink(ledger, accountId);
  assert.equal(stored.wallet_address?.toLowerCase(), SMART_A);
  assert.equal(stored.owner_address, null);
});

test("registro parcial só com owner também é tratado como imutável", () => {
  const { ledger, accountId } = fixture();
  ledger.db.prepare("UPDATE accounts SET wallet_address = NULL, owner_address = ? WHERE id = ?").run(OWNER_A, accountId);
  expectCode(() => ledger.linkWallet(accountId, SMART_B, OWNER_B), "WALLET_LINK_IMMUTABLE");
  const stored = storedLink(ledger, accountId);
  assert.equal(stored.wallet_address, null);
  assert.equal(stored.owner_address?.toLowerCase(), OWNER_A);
});

test("wallet de outra conta continua recusada e não altera o vínculo local", () => {
  const { ledger, accountId } = fixture();
  const other = login(ledger, "other@example.com");
  ledger.linkWallet(accountId, SMART_A, OWNER_A);

  expectCode(() => ledger.linkWallet(other.accountId, SMART_A, OWNER_A), "WALLET_ALREADY_LINKED");
  assert.equal(storedLink(ledger, other.accountId).wallet_address, null);
  assert.equal(storedLink(ledger, other.accountId).owner_address, null);
});

test("endereços inválidos ou iguais continuam recusados antes de qualquer escrita", () => {
  const { ledger, accountId } = fixture();
  expectCode(() => ledger.linkWallet(accountId, "0x123", OWNER_A), "INVALID_ADDRESS", 400);
  expectCode(() => ledger.linkWallet(accountId, SMART_A, SMART_A), "INVALID_ADDRESS", 400);
  assert.equal(storedLink(ledger, accountId).wallet_address, null);
});
