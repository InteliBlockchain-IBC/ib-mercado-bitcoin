import { syntheticLedger } from "../helpers/synthetic-ledger.ts";
import { test, vi, afterEach, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Ledger } from "../../src/lib/domain/ledger.ts";
import { stateEventStream } from "../../src/lib/server/sse.ts";

const NOW = 1_700_000_000_000;
const SESSION_MS = 24 * 60 * 60 * 1_000;

afterEach(() => {
  vi.useRealTimers();
});

function useClock(now = NOW) {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(now);
}

function login(ledger: Ledger, email: string, now = NOW) {
  ledger.requestCode(email, now);
  const result = ledger.login(email, "123456", now);
  return { token: result.token, accountId: ledger.accountForSession(result.token, now)! };
}

function fixture() {
  const ledger = syntheticLedger(":memory:");
  onTestFinished(() => ledger.close());
  return ledger;
}

type StateEvent = { user: { email: string } | null; wallet: { active: boolean }; transactions: unknown[] };

async function nextState(reader: ReadableStreamDefaultReader<Uint8Array>, buffer: { text: string }): Promise<StateEvent> {
  const decoder = new TextDecoder();
  for (;;) {
    const match = /event: state\ndata: (.*)\n\n/.exec(buffer.text);
    if (match) {
      buffer.text = buffer.text.slice(match.index + match[0].length);
      return JSON.parse(match[1]) as StateEvent;
    }
    const { value, done } = await reader.read();
    if (done) throw new Error("stream encerrado antes do evento");
    buffer.text += decoder.decode(value, { stream: true });
  }
}

function open(ledger: Ledger, token: string | null, heartbeatMs = 60_000) {
  const abort = new AbortController();
  const response = stateEventStream(ledger, token, abort.signal, heartbeatMs);
  const reader = response.body!.getReader();
  return { abort, reader, buffer: { text: "" } };
}

function listenerCount(ledger: Ledger, accountId: string): number {
  const emitter: unknown = Reflect.get(ledger, "changes");
  if (typeof emitter !== "object" || emitter === null || !("listenerCount" in emitter) || typeof emitter.listenerCount !== "function") {
    throw new Error("emitter de mudanças do ledger indisponível");
  }
  const count: unknown = Reflect.apply(emitter.listenerCount, emitter, [accountId]);
  if (typeof count !== "number") throw new Error("listenerCount não devolveu um número");
  return count;
}

test("stream válido entrega estado inicial, deduplica e fecha no abort", async () => {
  useClock();
  const ledger = fixture();
  const { token, accountId } = login(ledger, "sse@example.com");
  const { abort, reader, buffer } = open(ledger, token);

  const initial = await nextState(reader, buffer);
  assert.equal(initial.user?.email, "sse@example.com");
  assert.equal(initial.transactions.length, 0);

  ledger.notifyChange(accountId);
  await ledger.activateWallet(accountId);
  ledger.notifyChange(accountId);
  const changed = await nextState(reader, buffer);
  assert.equal(changed.wallet.active, true);

  abort.abort();
  assert.equal((await reader.read()).done, true);
  assert.equal(listenerCount(ledger, accountId), 0);
});

test("logout encerra o stream, remove listener e não envia estado posterior", async () => {
  useClock();
  const ledger = fixture();
  const { token, accountId } = login(ledger, "logout@example.com");
  const { reader, buffer } = open(ledger, token);
  await nextState(reader, buffer);
  assert.equal(listenerCount(ledger, accountId), 1);
  assert.equal(vi.getTimerCount(), 1);

  ledger.logout(token);
  ledger.notifyChange(accountId);

  assert.equal((await reader.read()).done, true);
  assert.equal(buffer.text.includes("event: state"), false);
  assert.equal(listenerCount(ledger, accountId), 0);
  assert.equal(vi.getTimerCount(), 0);
});

test("sessão expirada sem mudanças fecha no heartbeat", async () => {
  useClock();
  const ledger = fixture();
  const { token } = login(ledger, "idle@example.com");
  const { reader, buffer } = open(ledger, token);
  await nextState(reader, buffer);

  vi.setSystemTime(NOW + SESSION_MS);
  vi.runOnlyPendingTimers();

  assert.equal((await reader.read()).done, true);
  assert.equal(buffer.text.includes("event: state"), false);
});

test("sessão reapontada para outra conta fecha por divergência", async () => {
  useClock();
  const ledger = fixture();
  const first = login(ledger, "first@example.com");
  const second = login(ledger, "second@example.com");
  const { reader, buffer } = open(ledger, first.token);
  await nextState(reader, buffer);

  const tokenHash = createHash("sha256").update(first.token).digest("hex");
  ledger.db.prepare("UPDATE sessions SET account_id = ? WHERE token_hash = ?").run(second.accountId, tokenHash);
  ledger.notifyChange(first.accountId);

  assert.equal((await reader.read()).done, true);
  assert.equal(listenerCount(ledger, first.accountId), 0);
});

test("stream do token B não recebe mudanças da conta A", async () => {
  useClock();
  const ledger = fixture();
  const a = login(ledger, "a@example.com");
  const b = login(ledger, "b@example.com");
  const streamA = open(ledger, a.token);
  const streamB = open(ledger, b.token);
  await nextState(streamA.reader, streamA.buffer);
  await nextState(streamB.reader, streamB.buffer);

  await ledger.activateWallet(a.accountId);
  ledger.notifyChange(a.accountId);
  const eventA = await nextState(streamA.reader, streamA.buffer);
  assert.equal(eventA.user?.email, "a@example.com");

  await ledger.activateWallet(b.accountId);
  ledger.notifyChange(b.accountId);
  const eventB = await nextState(streamB.reader, streamB.buffer);
  assert.equal(eventB.user?.email, "b@example.com");
});

test("token inválido fecha antes do primeiro payload", async () => {
  useClock();
  const ledger = fixture();
  for (const token of [null, "f".repeat(64)]) {
    const { reader, buffer } = open(ledger, token);
    assert.equal((await reader.read()).done, true);
    assert.equal(buffer.text, "");
  }
});

test("heartbeat válido mantém a conexão e cancelamento do leitor remove os recursos", async () => {
  useClock();
  const ledger = fixture();
  const { token, accountId } = login(ledger, "keep-alive@example.com");
  const { reader, buffer } = open(ledger, token, 1_000);
  await nextState(reader, buffer);
  assert.equal(listenerCount(ledger, accountId), 1);
  vi.advanceTimersByTime(1_000);
  const ping = await reader.read();
  assert.equal(ping.done, false);
  assert.equal(new TextDecoder().decode(ping.value), ": ping\n\n");
  await reader.cancel();
  assert.equal((await reader.read()).done, true);
  assert.equal(listenerCount(ledger, accountId), 0);
  assert.equal(vi.getTimerCount(), 0);
  ledger.notifyChange(accountId);
  assert.equal(listenerCount(ledger, accountId), 0);
});
