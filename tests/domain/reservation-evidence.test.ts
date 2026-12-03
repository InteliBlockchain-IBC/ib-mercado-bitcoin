import { it, expect, onTestFinished, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, ledgerOptionsFromEnv } from "../../src/lib/domain/ledger.ts";
import { bindReservationIssuer } from "../../src/lib/domain/reservation-store.ts";
import { createReservationCapture, publicReservation, verifyReservationAttestation } from "../../src/lib/domain/reservation-certificate.ts";
import { reservationKeys } from "../../src/lib/server/reservation-key.ts";
import { simulatedWalletProvider, type WalletProvider } from "../../src/lib/wallet/wallet-provider.ts";
import { PrivyWalletProvider, createPrivyWalletProvider } from "../../src/lib/wallet/privy-wallet-provider.ts";
import { syntheticLedger, syntheticReservationKeys } from "../helpers/synthetic-ledger.ts";

async function account(ledger: Ledger, email = "reservation@example.test") {
  ledger.requestCode(email);
  const login = ledger.login(email, "123456");
  const id = ledger.accountForSession(login.token)!;
  await ledger.activateWallet(id);
  return id;
}
function tracked(ledger: Ledger): Ledger { onTestFinished(() => ledger.close()); return ledger; }
const input = {direction:"mb_to_wallet",amount:"1"};
const emptyProviderEnv: NodeJS.ProcessEnv = { NODE_ENV: "test" };

it("refuses a new reservation without an issuer before changing balances", async () => {
  const ledger = tracked(new Ledger(":memory:"));
  const id = await account(ledger), before = ledger.state(id);
  await expect(ledger.transfer(id,input,"reservation-missing-key")).rejects.toMatchObject({status:503});
  expect(ledger.state(id)).toEqual(before);
  expect(ledger.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'reservation_%'").all()).toEqual([]);
});

it("captures before submit, signs exact B/A and chains consecutive reservations", async () => {
  const submit = vi.fn<WalletProvider["submit"]>(simulatedWalletProvider.submit.bind(simulatedWalletProvider));
  const ledger = tracked(syntheticLedger(":memory:",{mode:"simulated",activate:simulatedWalletProvider.activate.bind(simulatedWalletProvider),route:simulatedWalletProvider.route.bind(simulatedWalletProvider),observe:simulatedWalletProvider.observe.bind(simulatedWalletProvider),signatureRequest:simulatedWalletProvider.signatureRequest.bind(simulatedWalletProvider),submit}));
  const id = await account(ledger);
  ledger.db.prepare("UPDATE accounts SET custodial_remainder=7, wallet_remainder=9, initial_micros=initial_micros+16 WHERE id=?").run(id);
  submit.mockImplementation(async (operation,now) => {
    expect(ledger.reservations.read(id,operation.id)).not.toBeNull();
    return simulatedWalletProvider.submit(operation,now);
  });
  const first = await ledger.transfer(id,input,"capture-first");
  const firstId = first.transactions[0].id;
  const a = ledger.reservations.read(id,firstId)!;
  expect(a.capture.witness.beforeBuckets).toEqual(["1000000","0","0","0"]);
  expect(a.capture.witness.afterBuckets).toEqual(["999900","100","0","0"]);
  expect(a.capture.witness.beforeRemainders).toEqual(["7","9"]);
  expect(a.capture.context[14]).toBe("10000000016");
  expect(verifyReservationAttestation(a.capture,ledger.reservations.verificationKey)).toBe(true);
  const second = await ledger.transfer(id,input,"capture-second");
  const secondId = second.transactions.find(tx => tx.id !== firstId)!.id;
  expect(ledger.reservations.read(id,secondId)!.capture.witness.beforeBuckets).toEqual(a.capture.witness.afterBuckets);
  await ledger.transfer(id,input,"capture-first");
  expect(ledger.reservations.read(id,firstId)).toEqual(a);
  expect(submit).toHaveBeenCalledTimes(2);
});

it.each(["insert","after"])("rolls back all writes after %s failure and permits same-key retry", async kind => {
  const submit = vi.fn(simulatedWalletProvider.submit.bind(simulatedWalletProvider));
  const ledger = tracked(syntheticLedger(":memory:",{mode:"simulated",activate:simulatedWalletProvider.activate.bind(simulatedWalletProvider),route:simulatedWalletProvider.route.bind(simulatedWalletProvider),observe:simulatedWalletProvider.observe.bind(simulatedWalletProvider),signatureRequest:simulatedWalletProvider.signatureRequest.bind(simulatedWalletProvider),submit}));
  const id = await account(ledger), before = ledger.state(id);
  ledger.db.exec(kind === "insert"
    ? "CREATE TRIGGER fail_capture BEFORE INSERT ON reservation_evidence BEGIN SELECT RAISE(ABORT,'capture failure'); END"
    : "CREATE TRIGGER fail_capture AFTER INSERT ON reservation_evidence BEGIN UPDATE accounts SET wallet_cents=wallet_cents+1, custodial_cents=custodial_cents-1; END");
  await expect(ledger.transfer(id,input,"rollback-same-key")).rejects.toBeTruthy();
  expect(ledger.state(id)).toEqual(before);
  expect(ledger.db.prepare("SELECT * FROM reservation_evidence").all()).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
  ledger.db.exec("DROP TRIGGER fail_capture");
  await ledger.transfer(id,input,"rollback-same-key");
  expect(submit).toHaveBeenCalledTimes(1);
});

it("rejects initial-total drift and signer failure without writes", async () => {
  const ledger = tracked(syntheticLedger(":memory:"));
  const id = await account(ledger);
  ledger.db.exec("UPDATE accounts SET initial_micros=initial_micros+1");
  await expect(ledger.transfer(id,input,"invalid-total")).rejects.toMatchObject({status:409});
  expect(ledger.state(id).transactions).toHaveLength(0);
  ledger.db.exec("UPDATE accounts SET initial_micros=initial_micros-1");
  const broken = tracked(new Ledger(":memory:",undefined,{reservationKeys:{...syntheticReservationKeys,sign:()=>{throw new Error("signer failed");}}}));
  bindReservationIssuer(broken.db,syntheticReservationKeys.publicKey!,"simulated");
  const other = await account(broken);
  await expect(broken.transfer(other,input,"broken-signer")).rejects.toMatchObject({status:503});
  expect(broken.state(other).transactions).toHaveLength(0);
});

it("enforces ownership before loading private evidence and never recreates deleted capture", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), a = await account(ledger), b = await account(ledger,"other@example.test");
  const state = await ledger.transfer(a,input,"ownership-key");
  const id = state.transactions[0].id;
  expect(()=>ledger.reservations.read(b,id)).toThrowError(expect.objectContaining({status:404}));
  ledger.db.prepare("DELETE FROM reservation_evidence WHERE transfer_id=?").run(id);
  expect(ledger.reservations.read(a,id)).toBeNull();
  await ledger.transfer(a,input,"ownership-key");
  expect(ledger.reservations.read(a,id)).toBeNull();
});

it("keeps ledger/account identity through restart, private-key loss, settlement and reset", async () => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-restart-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite");
  let ledger = syntheticLedger(path), id = await account(ledger);
  const state = await ledger.transfer(id,input,"restart-key",1000), tx = state.transactions[0].id;
  const original = ledger.reservations.read(id,tx)!;
  const ledgerId = ledger.reservations.ledgerId;
  ledger.close();
  ledger = tracked(new Ledger(path,undefined,{reservationKeys:reservationKeys(syntheticReservationKeys.publicKey!)}));
  expect(ledger.reservations.read(id,tx)).toEqual(original);
  await ledger.transfer(id,input,"restart-key",2000);
  await expect(ledger.transfer(id,input,"missing-private-key")).rejects.toMatchObject({status:503});
  await ledger.reconcileAll(100000);
  expect(ledger.reservations.read(id,tx)).toEqual(original);
  ledger.reset(id);
  expect(ledger.reservations.ledgerId).toBe(ledgerId);
  expect(()=>ledger.reservations.read(id,tx)).toThrowError(expect.objectContaining({status:404}));
  expect(ledger.db.prepare("SELECT * FROM reservation_evidence").all()).toEqual([]);
});

it.each(["key","binding","partial"])("rejects %s loss without blocking constructor, replay or reconcile", async kind => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-loss-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite");
  let ledger = syntheticLedger(path), id = await account(ledger);
  const tx = (await ledger.transfer(id,input,"loss-existing",1000)).transactions[0].id;
  if (kind === "binding") ledger.db.exec("DELETE FROM reservation_issuer");
  if (kind === "partial") ledger.db.exec("DROP TABLE reservation_evidence");
  ledger.close();
  ledger = tracked(new Ledger(path,undefined,{reservationKeys:kind === "key" ? reservationKeys(generateKeyPairSync("ed25519").publicKey) : syntheticReservationKeys}));
  await ledger.transfer(id,input,"loss-existing");
  await ledger.reconcileAll(100000);
  await expect(ledger.transfer(id,input,"loss-new-key")).rejects.toMatchObject({status:503});
  expect(()=>ledger.reservations.read(id,tx)).toThrowError(expect.objectContaining({status:503}));
});

it("explicit binding works before schema bootstrap without RPC and refuses key replacement/partial metadata", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const binding = bindReservationIssuer(db,syntheticReservationKeys.publicKey!,"privy");
    expect(bindReservationIssuer(db,syntheticReservationKeys.publicKey!,"privy")).toEqual(binding);
    expect(()=>bindReservationIssuer(db,generateKeyPairSync("ed25519").publicKey,"privy")).toThrow();
    db.exec("DELETE FROM reservation_issuer");
    expect(()=>bindReservationIssuer(db,syntheticReservationKeys.publicKey!,"privy")).toThrow();
  } finally { db.close(); }
  const privy = tracked(new Ledger(":memory:",createPrivyWalletProvider(emptyProviderEnv),ledgerOptionsFromEnv("privy",{})));
  expect(privy.mode).toBe("privy");
  expect(ledgerOptionsFromEnv("privy",{PRIVY_APP_ID:"public",POC_SIGNATURE_TIMEOUT_MS:"123",POC_OBSERVATION_TIMEOUT_MS:"456"})).toMatchObject({privyAppId:"public",signatureTimeoutMs:123,observationTimeoutMs:456,reservationKeys:{publicKey:null,sign:null}});
});

it("commits only matching attestation and rejects cache/projection/session races", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), accountId = await account(ledger);
  const id = (await ledger.transfer(accountId,input,"commit-race-key")).transactions[0].id;
  const previous = ledger.reservations.read(accountId,id)!;
  // Crypto proof verification is the caller's independent step; store rechecks attestation and ownership.
  const certificate = JSON.stringify({...publicReservation(previous.capture),proof:{}})+"\n";
  expect(()=>ledger.reservations.commitVerified(accountId,id,previous,certificate,()=>{throw new Error("session expired");})).toThrow("session expired");
  expect(ledger.reservations.read(accountId,id)!.certificate).toBeNull();
  const witness = previous.capture.witness;
  const alternate = createReservationCapture(
    previous.capture.context,
    { buckets: witness.beforeBuckets, remainders: witness.beforeRemainders },
    { buckets: witness.afterBuckets, remainders: witness.afterRemainders },
    syntheticReservationKeys.sign!,
  );
  const alternateCertificate = JSON.stringify({ ...publicReservation(alternate), proof: {} }) + "\n";
  const authorizeAlternate = vi.fn();
  expect(() => ledger.reservations.commitVerified(
    accountId,
    id,
    previous,
    alternateCertificate,
    authorizeAlternate,
  )).toThrowError(expect.objectContaining({ status: 409 }));
  expect(authorizeAlternate).toHaveBeenCalledOnce();
  expect(ledger.reservations.read(accountId, id)!.certificate).toBeNull();
  ledger.reservations.commitVerified(accountId,id,previous,certificate,()=>{});
  const cached = ledger.reservations.read(accountId,id)!;
  expect(cached.certificate).toBe(certificate);
  expect(cached.digest).not.toBe(previous.digest);
  expect(()=>ledger.reservations.commitVerified(accountId,id,previous,certificate,()=>{})).toThrowError(expect.objectContaining({status:409}));
  ledger.db.prepare("UPDATE transfers SET amount_cents=amount_cents+1 WHERE id=?").run(id);
  expect(()=>ledger.reservations.commitVerified(accountId,id,cached,certificate,()=>{})).toThrowError(expect.objectContaining({status:409}));
});

it("rejects capture tampering and allows normal financial status changes", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), accountId = await account(ledger);
  const id = (await ledger.transfer(accountId,input,"capture-tamper-key")).transactions[0].id;
  const old = ledger.reservations.read(accountId,id)!;
  ledger.db.prepare("UPDATE transfers SET status='unknown',failure_reason='pending' WHERE id=?").run(id);
  expect(ledger.reservations.read(accountId,id)).toEqual(old);
  ledger.db.prepare("UPDATE reservation_evidence SET capture=? WHERE transfer_id=?").run(JSON.stringify({...old.capture,signature:"A".repeat(88)}),id);
  expect(()=>ledger.reservations.read(accountId,id)).toThrowError(expect.objectContaining({status:409}));
});

it("serializes concurrent reservations and retains distinct captures", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), id = await account(ledger);
  await Promise.all([ledger.transfer(id,input,"concurrent-first"),ledger.transfer(id,input,"concurrent-second")]);
  expect(ledger.state(id).balances.custodialReserved).toBe("2.00");
  expect(ledger.db.prepare("SELECT * FROM reservation_evidence").all()).toHaveLength(2);
});

it("does not initialize a provider for missing keys or an existing idempotent operation", async () => {
  const initialize = vi.fn(async () => { throw new Error("provider must not initialize"); });
  const provider = {mode:"simulated" as const, initialize, activate:simulatedWalletProvider.activate.bind(simulatedWalletProvider), route:simulatedWalletProvider.route.bind(simulatedWalletProvider), submit:simulatedWalletProvider.submit.bind(simulatedWalletProvider), observe:simulatedWalletProvider.observe.bind(simulatedWalletProvider), signatureRequest:simulatedWalletProvider.signatureRequest.bind(simulatedWalletProvider)};
  const missing = tracked(new Ledger(":memory:",provider)), missingAccount = await account(missing);
  await expect(missing.transfer(missingAccount,input,"no-provider-init")).rejects.toMatchObject({status:503});
  expect(initialize).not.toHaveBeenCalled();
  const directory = mkdtempSync(join(tmpdir(),"reservation-no-init-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite");
  const first = syntheticLedger(path), id = await account(first);
  await first.transfer(id,input,"replay-no-provider");
  first.close();
  const reopened = tracked(new Ledger(path,provider));
  await reopened.transfer(id,input,"replay-no-provider");
  await expect(reopened.transfer(id,{...input,amount:"2"},"replay-no-provider")).rejects.toMatchObject({status:409});
  expect(initialize).not.toHaveBeenCalled();
});

it("checks cached bytes without rewriting them and rejects reset/deletion/binding races", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), accountId = await account(ledger);
  const id = (await ledger.transfer(accountId,input,"check-read-only")).transactions[0].id;
  const before = ledger.reservations.read(accountId,id)!;
  ledger.db.exec("CREATE TRIGGER no_cache_writes BEFORE UPDATE ON reservation_evidence BEGIN SELECT RAISE(ABORT,'unexpected write'); END");
  expect(()=>ledger.reservations.checkVerified(accountId,id,before,()=>{})).not.toThrow();
  ledger.db.exec("DROP TRIGGER no_cache_writes");
  ledger.db.prepare("UPDATE reservation_evidence SET certificate='changed' WHERE transfer_id=?").run(id);
  expect(()=>ledger.reservations.checkVerified(accountId,id,before,()=>{})).toThrowError(expect.objectContaining({status:409}));
  ledger.db.prepare("UPDATE reservation_evidence SET certificate=NULL WHERE transfer_id=?").run(id);
  ledger.db.exec("DELETE FROM reservation_issuer");
  expect(()=>ledger.reservations.checkVerified(accountId,id,before,()=>{})).toThrowError(expect.objectContaining({status:503}));
  ledger.reset(accountId);
  expect(()=>ledger.reservations.checkVerified(accountId,id,before,()=>{})).toThrowError(expect.objectContaining({status:404}));
});

it("captures the reverse direction and accepts the largest valid total without Number conversion", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), id = await account(ledger);
  ledger.db.exec("UPDATE accounts SET custodial_cents=0,wallet_cents=922337203685477,custodial_remainder=5807,initial_micros=9223372036854775807");
  const tx = (await ledger.transfer(id,{direction:"wallet_to_mb",amount:"1"},"reverse-max-total")).transactions[0].id;
  const capture = ledger.reservations.read(id,tx)!.capture;
  expect(capture.context[12]).toBe(1);
  expect(capture.context[14]).toBe("9223372036854775807");
  expect(capture.witness.afterBuckets).toEqual(["0","0","922337203685377","100"]);
});

it("shares the same binding across two SQLite writers", async () => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-writers-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite"), first = tracked(syntheticLedger(path)), id = await account(first);
  const second = tracked(syntheticLedger(path));
  expect(second.reservations.ledgerId).toBe(first.reservations.ledgerId);
  await Promise.all([first.transfer(id,input,"writer-first-key"),second.transfer(id,input,"writer-second-key")]);
  expect(first.state(id).balances.custodialReserved).toBe("2.00");
  const captures = first.db.prepare("SELECT capture FROM reservation_evidence ORDER BY rowid").all().map(row=>JSON.parse(String(row.capture)));
  expect(captures[0].witness.afterBuckets).toEqual(captures[1].witness.beforeBuckets);
});

it("runs create/export-public/bind CLI on a new database without provider configuration", () => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-cli-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const privatePath = join(directory,"issuer.pem"), publicPath = join(directory,"issuer.public.pem"), database = join(directory,"new.sqlite");
  const run = (args: string[]) => spawnSync(process.execPath,["scripts/security/reservation-key.mjs",...args],{encoding:"utf8",env:{PATH:process.env.PATH,NODE_ENV:"test"},timeout:10000});
  expect(run(["create","--private",privatePath,"--public",publicPath]).status).toBe(0);
  expect(run(["export-public","--private",privatePath,"--public",publicPath]).status).toBe(0);
  const first = run(["bind","--database",database,"--public",publicPath,"--mode","privy"]);
  expect(first.status,first.stderr).toBe(0);
  const second = run(["bind","--database",database,"--public",publicPath,"--mode","privy"]);
  expect(second.stdout).toBe(first.stdout);
  const options = ledgerOptionsFromEnv("privy",{MB_RESERVATION_SIGNING_KEY_PATH:privatePath,MB_RESERVATION_VERIFY_KEY_PATH:publicPath,PRIVY_APP_ID:"public-app",POC_SIGNATURE_TIMEOUT_MS:"12000",POC_OBSERVATION_TIMEOUT_MS:"34000"});
  expect(options).toMatchObject({privyAppId:"public-app",signatureTimeoutMs:12000,observationTimeoutMs:34000});
  expect(options.reservationKeys?.sign).toBeTypeOf("function");
  const ledger = tracked(new Ledger(database,createPrivyWalletProvider(emptyProviderEnv),options));
  expect(ledger.mode).toBe("privy");
  expect(ledger.reservations.verificationKey.asymmetricKeyType).toBe("ed25519");
});

it("migrates an old financial schema additively without automatic binding or retrospective capture", async () => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-old-schema-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite");
  const first = syntheticLedger(path), id = await account(first);
  const tx = (await first.transfer(id,input,"legacy-existing")).transactions[0].id;
  first.db.exec("DROP TABLE reservation_evidence; DROP TABLE reservation_issuer");
  first.close();
  const ledger = tracked(new Ledger(path,undefined,{reservationKeys:syntheticReservationKeys}));
  expect(ledger.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'reservation_%'").all()).toEqual([]);
  await ledger.transfer(id,input,"legacy-existing");
  expect(ledger.state(id).transactions).toHaveLength(1);
  bindReservationIssuer(ledger.db,syntheticReservationKeys.publicKey!,"simulated");
  expect(ledger.reservations.read(id,tx)).toBeNull();
  await ledger.transfer(id,input,"legacy-existing");
  expect(ledger.reservations.read(id,tx)).toBeNull();
});

it.each(["amount_cents","direction","created_at","wallet_address","from_address","to_address","account_id"])("rejects historical %s projection changes", async field => {
  const ledger = tracked(syntheticLedger(":memory:")), id = await account(ledger), other = await account(ledger,"projection-other@example.test");
  const tx = (await ledger.transfer(id,input,"projection-test")).transactions[0].id;
  const previous = ledger.reservations.read(id,tx)!;
  const changes: Record<string,string|number> = {amount_cents:101,direction:"wallet_to_mb",created_at:1,wallet_address:"0x"+"ff".repeat(20),from_address:"0x"+"ff".repeat(20),to_address:"0x"+"ff".repeat(20),account_id:other};
  ledger.db.prepare(`UPDATE transfers SET ${field}=? WHERE id=?`).run(changes[field],tx);
  expect(()=>ledger.reservations.checkVerified(id,tx,previous,()=>{})).toThrowError(expect.objectContaining({status:field === "account_id" ? 404 : 409}));
});

it("fails explicitly on a busy writer, without submit or loss of the retry key", async () => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-busy-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite"), ledger = tracked(syntheticLedger(path)), id = await account(ledger);
  ledger.db.exec("PRAGMA busy_timeout=1");
  const writer = new DatabaseSync(path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await expect(ledger.transfer(id,input,"busy-retry-key")).rejects.toThrow(/locked|busy/i);
    writer.exec("ROLLBACK");
    expect(ledger.state(id).transactions).toHaveLength(0);
    await ledger.transfer(id,input,"busy-retry-key");
    expect(ledger.state(id).transactions).toHaveLength(1);
  } finally { writer.close(); }
});

it("rejects oversized persisted capture/cache before publication", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), accountId = await account(ledger);
  const id = (await ledger.transfer(accountId,input,"oversized-row-key")).transactions[0].id;
  const previous = ledger.reservations.read(accountId,id)!;
  ledger.db.prepare("UPDATE reservation_evidence SET certificate=? WHERE transfer_id=?").run("x".repeat(57345),id);
  expect(()=>ledger.reservations.read(accountId,id)).toThrowError(expect.objectContaining({status:409}));
  ledger.db.prepare("UPDATE reservation_evidence SET certificate=NULL,capture=? WHERE transfer_id=?").run(" ".repeat(16385),id);
  expect(()=>ledger.reservations.read(accountId,id)).toThrowError(expect.objectContaining({status:409}));
  ledger.db.prepare("UPDATE reservation_evidence SET capture=? WHERE transfer_id=?").run(JSON.stringify(previous.capture),id);
  expect(()=>ledger.reservations.commitVerified(accountId,id,previous," ".repeat(57345),()=>{})).toThrowError(expect.objectContaining({status:409}));
});

it("preserves captures and cascade foreign keys across an older transfers-table rebuild", async () => {
  const directory = mkdtempSync(join(tmpdir(),"reservation-upgrade-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite"), first = syntheticLedger(path), accountId = await account(first);
  const id = (await first.transfer(accountId,input,"upgrade-existing")).transactions[0].id;
  const before = first.reservations.read(accountId,id)!;
  first.db.prepare("INSERT INTO transfer_candidates(transfer_id,tx_hash) VALUES (?,?)").run(id,"0x"+"ab".repeat(32));
  first.db.prepare("INSERT INTO transfer_token_recovery(transfer_id,status,settles_at) VALUES (?,'processing',123)").run(id);
  first.db.exec("ALTER TABLE transfers DROP COLUMN signed_payload");
  first.close();
  const ledger = tracked(new Ledger(path,undefined,{reservationKeys:syntheticReservationKeys}));
  expect(ledger.reservations.read(accountId,id)).toEqual(before);
  expect(ledger.db.prepare("PRAGMA foreign_key_list(reservation_evidence)").all()[0].table).toBe("transfers");
  expect(ledger.db.prepare("SELECT tx_hash FROM transfer_candidates WHERE transfer_id=?").get(id)!.tx_hash).toBe("0x"+"ab".repeat(32));
  expect(ledger.db.prepare("SELECT status FROM transfer_token_recovery WHERE transfer_id=?").get(id)!.status).toBe("processing");
  for (const table of ["transfer_candidates","transfer_token_recovery"]) {
    expect(ledger.db.prepare(`PRAGMA foreign_key_list(${table})`).all()[0].table).toBe("transfers");
  }
  await ledger.transfer(accountId,input,"upgrade-new-key");
  ledger.reset(accountId);
  expect(ledger.db.prepare("SELECT * FROM reservation_evidence").all()).toEqual([]);
  expect(ledger.db.prepare("SELECT * FROM transfer_candidates").all()).toEqual([]);
  expect(ledger.db.prepare("SELECT * FROM transfer_token_recovery").all()).toEqual([]);
});

it("matches Privy persisted units and keeps the signed historical token after provider configuration changes", async () => {
  const token = "0x"+"11".repeat(20) as `0x${string}`;
  const treasury = "0x"+"77".repeat(20) as `0x${string}`;
  const wallet = "0x"+"ab".repeat(20), owner = "0x"+"cc".repeat(20);
  const directory = mkdtempSync(join(tmpdir(),"reservation-privy-"));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,"ledger.sqlite");
  const provider = (configuredToken: `0x${string}`) => new PrivyWalletProvider({token:configuredToken,treasury:{address:treasury,prepareTransfer:async()=>({txHash:("0x"+"dd".repeat(32)) as `0x${string}`})},publicClient:{} as never,confirmationClient:{} as never,userOperations:{getUserOperationReceipt:async()=>null}});
  const first = syntheticLedger(path,provider(token));
  first.requestCode("privy-capture@example.test");
  const login = first.login("privy-capture@example.test","123456"), accountId = first.accountForSession(login.token)!;
  first.linkWallet(accountId,wallet,owner);
  const id = (await first.transfer(accountId,input,"privy-capture-key")).transactions[0].id;
  const previous = first.reservations.read(accountId,id)!;
  expect(previous.capture.context[7]).toBe(token);
  expect(previous.capture.context[8]).toBe(treasury);
  expect(previous.capture.context[9]).toBe(wallet);
  first.close();
  const second = tracked(new Ledger(path,provider(("0x"+"22".repeat(20)) as `0x${string}`),{reservationKeys:reservationKeys(syntheticReservationKeys.publicKey!)}));
  expect(second.reservations.read(accountId,id)).toEqual(previous);
  second.db.prepare("UPDATE transfers SET amount_units=amount_units+1 WHERE id=?").run(id);
  expect(()=>second.reservations.read(accountId,id)).toThrowError(expect.objectContaining({status:409}));
});

it("refuses to label old simulated financial data as Privy during explicit binding", async () => {
  const ledger = tracked(syntheticLedger(":memory:")), accountId = await account(ledger);
  await ledger.transfer(accountId,input,"mode-inference-key");
  ledger.db.exec("DROP TABLE reservation_evidence; DROP TABLE reservation_issuer; DROP TABLE ledger_mode");
  expect(()=>bindReservationIssuer(ledger.db,syntheticReservationKeys.publicKey!,"privy")).toThrowError(expect.objectContaining({status:503}));
  expect(ledger.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'reservation_%'").all()).toEqual([]);
  expect(()=>bindReservationIssuer(ledger.db,syntheticReservationKeys.publicKey!,"simulated")).not.toThrow();
});
