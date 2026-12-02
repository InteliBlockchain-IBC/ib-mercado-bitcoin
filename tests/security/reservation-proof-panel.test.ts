import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReservationProofPanelView } from "../../src/components/security/reservation-proof-panel.tsx";
import { TransactionDetail } from "../../src/components/activity/transaction-detail.tsx";
import type { Transaction } from "../../src/lib/domain/contracts.ts";
import type {
  ReservationCopyStatus,
  ReservationProofPanelViewProps,
} from "../../src/components/security/reservation-proof-panel.tsx";
import {
  createReservationProofApi,
  createReservationProofSession,
  initialReservationProofState,
  parseReservationCertificateText,
  parseReservationProofResponse,
  reservationCertificateFilename,
  reservationCliGuidance,
  reservationExpectedFilename,
  reservationProofEndpoint,
} from "../../src/lib/client/reservation-proof-view.ts";
import type {
  ReservationExpected,
  ReservationProofApi,
  ReservationProofFile,
  ReservationProofResponse,
  ReservationProofSession,
  ReservationProofState,
} from "../../src/lib/client/reservation-proof-view.ts";
import {
  reservationPublicInputs,
  serializeReservationCertificate,
} from "../../src/lib/domain/reservation-certificate.ts";
import type {
  ReservationCertificate,
  ReservationContext,
} from "../../src/lib/domain/reservation-certificate.ts";

const operationA = "11111111-1111-4111-8111-111111111111";
const operationB = "22222222-2222-4222-8222-222222222222";
const ledgerId = "33333333-3333-4333-8333-333333333333";
const accountId = "44444444-4444-4444-8444-444444444444";
const keyId = "c".repeat(64);
const otherKeyId = "f".repeat(64);

function expectedFor(operationId: string, amountMicros = "1250000"): ReservationExpected {
  return { ledgerId, accountId, operationId, mode: "simulated", amountMicros, direction: 0 };
}

function certificateFor(operationId: string, amountMicros = "1250000"): string {
  const context: ReservationContext = [
    "mbwb.reservation.context.v1",
    ledgerId,
    accountId,
    operationId,
    "simulated",
    "11155111",
    `0x${"1".repeat(40)}`,
    null,
    null,
    null,
    (BigInt(amountMicros) / 10_000n).toString(),
    amountMicros,
    0,
    "1767225600000",
    "10000000",
  ];
  const beforeCommitment = "a".repeat(64);
  const afterCommitment = "b".repeat(64);
  const signature = Buffer.alloc(64, 9).toString("base64");
  const attestation = { context, beforeCommitment, afterCommitment, keyId, signature };
  const certificate: ReservationCertificate = {
    schema: "mbwb.reservation.certificate.v1",
    protocol: "ultrahonk-evm-zk",
    ...attestation,
    proof: {
      circuitDigest: "d".repeat(64),
      verificationKeyDigest: "e".repeat(64),
      publicInputs: reservationPublicInputs(attestation),
      proof: Buffer.alloc(64, 7).toString("base64"),
    },
  };
  return serializeReservationCertificate(certificate);
}

function readyFor(operationId: string): ReservationProofResponse {
  return parseReservationProofResponse({
    status: "ready",
    expected: expectedFor(operationId),
    keyId,
    certificate: certificateFor(operationId),
  }, operationId);
}

function capturedFor(operationId: string): ReservationProofResponse {
  return { status: "captured", expected: expectedFor(operationId), keyId };
}

function view(
  state: ReservationProofState,
  copyStatus: ReservationCopyStatus = "idle",
  operationId = operationA,
): string {
  const props: ReservationProofPanelViewProps = {
    operationId,
    state,
    copyStatus,
    onGenerate: () => {},
    onRefresh: () => {},
    onDownloadCertificate: () => {},
    onDownloadExpected: () => {},
    onCopyGuidance: () => {},
  };
  return renderToStaticMarkup(createElement(ReservationProofPanelView, props));
}

function stateWith(response: ReservationProofResponse | null, overrides: Partial<ReservationProofState> = {}): ReservationProofState {
  return { ...initialReservationProofState, response, ...overrides };
}

const transaction: Transaction = {
  id: operationA,
  direction: "mb_to_wallet",
  amount: "1.25",
  amountMicros: "1250000",
  status: "confirmed",
  simulationOutcome: "confirmed",
  simulationId: "simulation-1",
  hash: null,
  txHash: null,
  explorerUrl: null,
  userOpHash: null,
  fromAddress: null,
  toAddress: null,
  amountUnits: null,
  signatureRequest: null,
  failureReason: null,
  createdAt: "2026-12-01T12:00:00.000Z",
  settlesAt: "2026-12-01T12:00:05.000Z",
  submittedAt: null,
  settledAt: "2026-12-01T12:00:05.000Z",
  idempotencyKey: "reservation-ui-1",
};

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function flush() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

const sessions: ReservationProofSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
  vi.unstubAllGlobals();
});

function session(operationId: string, api: ReservationProofApi, saves: ReservationProofFile[] = [], sessionKey = "simulated:a@example.test:0") {
  const created = createReservationProofSession({
    operationId,
    sessionKey,
    api,
    save: (file) => saves.push(file),
  });
  sessions.push(created);
  return created;
}

test("aceita unavailable sem inventar captura e descarta campos extras", () => {
  assert.deepEqual(
    parseReservationProofResponse({ status: "unavailable", extra: "ignorado" }, operationA),
    { status: "unavailable" },
  );
});

test("captured expõe somente expected e keyId, mesmo se o servidor enviar certificado antes da hora", () => {
  const parsed = parseReservationProofResponse({
    status: "captured",
    expected: { ...expectedFor(operationA), witness: { salt: "segredo" } },
    keyId,
    certificate: certificateFor(operationA),
    extra: true,
  }, operationA);
  assert.deepEqual(parsed, { status: "captured", expected: expectedFor(operationA), keyId });
  assert.equal(JSON.stringify(parsed).includes("certificate"), false);
  assert.equal(JSON.stringify(parsed).includes("segredo"), false);
  assert.equal(JSON.stringify(parsed).includes("witness"), false);
});

test("ready exige certificado canônico com um LF, keyId e expected da mesma operação", () => {
  const certificate = certificateFor(operationA);
  const parsed = parseReservationProofResponse({
    status: "ready",
    expected: expectedFor(operationA),
    keyId,
    certificate,
    extra: true,
  }, operationA);
  assert.equal(parsed.status, "ready");
  if (parsed.status !== "ready") return;
  assert.equal(parsed.certificate, certificate);
  assert.equal(parsed.certificateBytes, Buffer.byteLength(certificate));
  assert.deepEqual(parsed.expected, expectedFor(operationA));
});

test("rejeita certificado sem LF, com CRLF, espaços, chave trocada ou operação diferente", () => {
  const certificate = certificateFor(operationA);
  const parsed = JSON.parse(certificate) as Record<string, unknown>;
  const reordered = JSON.stringify({
    protocol: parsed.protocol,
    schema: parsed.schema,
    context: parsed.context,
    beforeCommitment: parsed.beforeCommitment,
    afterCommitment: parsed.afterCommitment,
    keyId: parsed.keyId,
    signature: parsed.signature,
    proof: parsed.proof,
  }) + "\n";
  const cases: unknown[] = [
    certificate.slice(0, -1),
    `${certificate}\n`,
    certificate.replace("\n", "\r\n"),
    certificate.replace('"schema"', '"schema" '),
    reordered,
    certificate.replace("mbwb.reservation.certificate.v1", "outra"),
    JSON.stringify({ ...parsed, witness: { salt: "segredo" } }) + "\n",
    "x".repeat(57_345),
  ];
  for (const value of cases) {
    assert.throws(
      () => parseReservationProofResponse({ status: "ready", expected: expectedFor(operationA), keyId, certificate: value }, operationA),
      /certificado|comprovante/i,
    );
  }
  assert.throws(
    () => parseReservationProofResponse({ status: "ready", expected: expectedFor(operationA), keyId: otherKeyId, certificate }, operationA),
    /certificado/i,
  );
  assert.throws(
    () => parseReservationProofResponse({
      status: "ready",
      expected: expectedFor(operationA, "2500000"),
      keyId,
      certificate,
    }, operationA),
    /certificado/i,
  );
  assert.throws(() => parseReservationProofResponse({
    status: "ready",
    expected: expectedFor(operationA),
    keyId,
    certificate,
  }, operationB), /comprovante/i);
});

test("rejeita base64 não canônico da prova mesmo decodificando para os mesmos bytes", () => {
  const certificate = certificateFor(operationA);
  const parsed = JSON.parse(certificate) as { proof: { proof: string } };
  const original = parsed.proof.proof;
  assert.equal(original.slice(-4), "Bw==");
  const nonCanonical = `${original.slice(0, -4)}Bx==`;
  assert.deepEqual(Buffer.from(nonCanonical, "base64"), Buffer.from(original, "base64"));
  parsed.proof.proof = nonCanonical;
  const body = JSON.stringify(parsed) + "\n";
  assert.throws(
    () => parseReservationCertificateText(body, expectedFor(operationA), keyId),
    /certificado/i,
  );
});

test("expected rejeita UUID malformado, valor fracionário, modo e direção fora do contrato", () => {
  const valid = expectedFor(operationA);
  for (const expected of [
    { ...valid, ledgerId: "curto" },
    { ...valid, operationId: operationB },
    { ...valid, amountMicros: "1250001" },
    { ...valid, amountMicros: "0" },
    { ...valid, mode: "evm" },
    { ...valid, direction: 2 },
  ]) {
    assert.throws(
      () => parseReservationProofResponse({ status: "captured", expected, keyId }, operationA),
      /comprovante/i,
    );
  }
  assert.throws(
    () => parseReservationProofResponse({ status: "captured", expected: valid, keyId: "curta" }, operationA),
    /comprovante/i,
  );
});

test("cliente usa GET no item e POST em /prove com corpo vazio", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ status: "unavailable" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const api = createReservationProofApi();
  await api.read(operationA);
  await api.prove(operationA);
  assert.equal(calls[0].url, reservationProofEndpoint(operationA));
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].url, `${reservationProofEndpoint(operationA)}/prove`);
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.body, "{}");
  assert.equal(calls[1].init.headers && (calls[1].init.headers as Record<string, string>)["Content-Type"], "application/json");
});

test("download do expected só existe depois da referência e não gera certificado", async () => {
  const saves: ReservationProofFile[] = [];
  const api: ReservationProofApi = {
    read: async () => capturedFor(operationA),
    prove: async () => readyFor(operationA),
  };
  const proof = session(operationA, api, saves);
  proof.downloadCertificate();
  assert.equal(saves.length, 0);
  proof.start();
  await flush();
  assert.equal(proof.getSnapshot().response?.status, "captured");
  proof.downloadCertificate();
  assert.equal(saves.length, 0);
  proof.downloadExpected();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].filename, reservationExpectedFilename(operationA));
  assert.equal(saves[0].content, `${JSON.stringify(expectedFor(operationA))}\n`);
  assert.equal(saves[0].mime, "application/json");
});

test("resposta atrasada de A não pinta nem baixa na operação B", async () => {
  const delayedRead = deferred<unknown>();
  const saves: ReservationProofFile[] = [];
  const apiA: ReservationProofApi = {
    read: () => delayedRead.promise,
    prove: async () => readyFor(operationA),
  };
  const sessionA = session(operationA, apiA, saves);
  sessionA.start();
  assert.equal(sessionA.getSnapshot().activity, "loading");

  const sessionB = session(operationB, {
    read: async () => readyFor(operationB),
    prove: async () => readyFor(operationB),
  }, saves, "simulated:b@example.test:0");
  sessionB.start();
  await flush();
  assert.equal(sessionB.getSnapshot().response?.status, "ready");
  assert.equal(saves.length, 0);

  sessionA.destroy();
  delayedRead.resolve(readyFor(operationA));
  await flush();

  assert.notEqual(sessionA.getSnapshot().response?.status, "ready");
  sessionA.downloadCertificate();
  sessionA.downloadExpected();
  assert.equal(saves.length, 0);

  sessionB.downloadCertificate();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].filename, reservationCertificateFilename(operationB));
  assert.equal(saves[0].content, certificateFor(operationB));
  assert.notEqual(saves[0].content, certificateFor(operationA));
});

test("geração atrasada depois do logout não publica ready nem download", async () => {
  const delayedProve = deferred<unknown>();
  const saves: ReservationProofFile[] = [];
  const proof = session(operationA, {
    read: async () => capturedFor(operationA),
    prove: () => delayedProve.promise,
  }, saves);
  proof.start();
  await flush();
  assert.equal(proof.getSnapshot().response?.status, "captured");

  const generation = proof.generate();
  assert.equal(proof.getSnapshot().activity, "generating");
  proof.destroy();
  delayedProve.resolve(readyFor(operationA));
  await generation;
  await flush();

  assert.notEqual(proof.getSnapshot().response?.status, "ready");
  proof.downloadCertificate();
  assert.equal(saves.length, 0);
});

test("refresh mais novo vence requisição antiga e impede ready/download obsoletos", async () => {
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  let calls = 0;
  let firstSignal: AbortSignal | undefined;
  const saves: ReservationProofFile[] = [];
  const proof = session(operationA, {
    read: (_operation, signal) => {
      calls += 1;
      if (calls === 1) {
        firstSignal = signal;
        return first.promise;
      }
      return second.promise;
    },
    prove: async () => readyFor(operationA),
  }, saves);
  proof.start();
  const refresh = proof.refresh();
  assert.equal(firstSignal?.aborted, true);

  second.resolve(capturedFor(operationA));
  await refresh;
  assert.equal(proof.getSnapshot().response?.status, "captured");

  first.resolve(readyFor(operationA));
  await flush();
  assert.equal(proof.getSnapshot().response?.status, "captured");
  proof.downloadCertificate();
  assert.equal(saves.length, 0);
});

test("certificado de outra operação devolvido no prove vira erro, não ready", async () => {
  const saves: ReservationProofFile[] = [];
  const proof = session(operationA, {
    read: async () => capturedFor(operationA),
    prove: async () => readyFor(operationB),
  }, saves);
  proof.start();
  await flush();
  await proof.generate();

  const state = proof.getSnapshot();
  assert.equal(state.response?.status, "captured");
  assert.match(state.error, /comprovante/i);
  proof.downloadCertificate();
  assert.equal(saves.length, 0);
});

test("ready com outro expected não substitui a referência exibida antes de gerar", async () => {
  const saves: ReservationProofFile[] = [];
  const differentAmount = parseReservationProofResponse({
    status: "ready",
    expected: expectedFor(operationA, "2500000"),
    keyId,
    certificate: certificateFor(operationA, "2500000"),
  }, operationA);
  const proof = session(operationA, {
    read: async () => capturedFor(operationA),
    prove: async () => differentAmount,
  }, saves);
  proof.start();
  await flush();
  await proof.generate();

  const state = proof.getSnapshot();
  assert.equal(state.response?.status, "captured");
  assert.match(state.error, /não corresponde à captura exibida/i);
  proof.downloadCertificate();
  assert.equal(saves.length, 0);
});

test("geração ready libera o certificado exato da captura exibida", async () => {
  const saves: ReservationProofFile[] = [];
  const certificate = certificateFor(operationA);
  const proof = session(operationA, {
    read: async () => capturedFor(operationA),
    prove: async () => parseReservationProofResponse({
      status: "ready",
      expected: expectedFor(operationA),
      keyId,
      certificate,
    }, operationA),
  }, saves);
  proof.start();
  await flush();
  await proof.generate();
  assert.equal(proof.getSnapshot().response?.status, "ready");
  assert.equal(proof.getSnapshot().error, "");
  assert.equal(saves.length, 0);

  proof.downloadCertificate();
  proof.downloadExpected();
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[0], {
    filename: reservationCertificateFilename(operationA),
    content: certificate,
    mime: "application/json",
  });
  assert.equal(saves[1].content, `${JSON.stringify(expectedFor(operationA))}\n`);
});

test("estado vazio mostra a operação real e não promete download antes da captura", () => {
  const html = view(stateWith(null));
  assert.match(html, /Operação \(tx\.id\)/);
  assert.match(html, new RegExp(operationA));
  assert.match(html, /Consultando a captura desta operação/);
  assert.match(html, /estado financeiro/i);
  assert.doesNotMatch(html, /Baixar certificado/);
  assert.doesNotMatch(html, /Gerar comprovante/);
});

test("unavailable não atribui idade e trata captura removida sem afirmar legado", () => {
  const html = view(stateWith({ status: "unavailable" }));
  assert.match(html, /Sem captura assinada disponível/);
  assert.match(html, /anterior à ativação/);
  assert.match(html, /captura removida/);
  assert.match(html, /não distingue esses casos/);
  assert.match(html, /Consultar novamente/);
  assert.doesNotMatch(html, /Baixar certificado/);
  assert.doesNotMatch(html, /legado/i);
  assert.doesNotMatch(html, /witness|beforeSalt|afterSalt|buckets/i);
});

test("captured mostra operationId, expected, chave e valor antes de gerar", () => {
  const html = view(stateWith(capturedFor(operationA)));
  assert.match(html, /Captura assinada disponível/);
  assert.match(html, new RegExp(operationA));
  assert.match(html, new RegExp(ledgerId));
  assert.match(html, new RegExp(accountId));
  assert.match(html, new RegExp(keyId));
  assert.match(html, /1,25 Mock USDC/);
  assert.match(html, /1\.250\.000 micros/);
  assert.match(html, /Conta MB para wallet/);
  assert.match(html, /baixe o expected antes de gerar/i);
  assert.match(html, /<button[^>]*>Gerar comprovante<\/button>/);
  assert.match(html, /<button[^>]*>Baixar expected<\/button>/);
  assert.doesNotMatch(html, /Baixar certificado/);
  assert.match(html, /Copiar comando da CLI/);
});

test("modo privy usa o mesmo painel sem trocar o contrato", () => {
  const html = view(stateWith({
    status: "captured",
    expected: { ...expectedFor(operationA), mode: "privy" },
    keyId,
  }));
  assert.match(html, /Privy · Sepolia/);
  assert.match(html, /Captura assinada disponível/);
  assert.match(html, /Gerar comprovante/);
});

test("geração desabilita as ações e anuncia o trabalho em andamento", () => {
  const html = view(stateWith(capturedFor(operationA), { activity: "generating" }));
  assert.match(html, /role="status"/);
  assert.match(html, /Gerando e conferindo o comprovante/);
  assert.match(html, /<button[^>]*disabled[^>]*>Gerando\.\.\.<\/button>/);
  assert.match(html, /<button[^>]*disabled[^>]*>Baixar expected<\/button>/);
});

test("ready mostra download do certificado, expected separado e comando da CLI", () => {
  const parsed = readyFor(operationA);
  if (parsed.status !== "ready") throw new Error("fixture");
  const html = view(stateWith(parsed));
  assert.match(html, /Certificado pronto/);
  assert.match(html, /private-proof-result|private-proof-status/);
  assert.match(html, new RegExp(`${parsed.certificateBytes} bytes`));
  assert.match(html, new RegExp(reservationCertificateFilename(operationA)));
  assert.match(html, /<button[^>]*>Baixar certificado<\/button>/);
  assert.match(html, /<button[^>]*>Baixar expected<\/button>/);
  assert.match(html, /Copiar comando da CLI/);
  assert.match(html, /node experiments\/private-reservation\/scripts\/cli\.mjs verify/);
  assert.match(html, /trusted-public-key/);
  assert.match(html, /expected/);
  assert.doesNotMatch(html, /verificação independente deste servidor/i);
  assert.match(html, /chave pública recebida por outro canal/);
});

test("limites separam comprovante de envio, liquidação, saldo e solvência", () => {
  const html = view(stateWith(capturedFor(operationA)));
  assert.match(html, /Não comprova que a transferência foi enviada, recebida ou liquidada/i);
  assert.match(html, /Não comprova o saldo atual da conta nem a solvência do emissor/i);
  assert.match(html, /estado financeiro desta operação continua no resumo acima/i);
  assert.match(html, /baixado manualmente/i);
  assert.doesNotMatch(html, /transação segura|saldo garantido|histórico íntegro|prova de solvência/i);
  assert.doesNotMatch(html, /witness|beforeSalt|afterSalt|buckets|remainders/i);
});

test("painel monta dentro do detalhe da operação e preserva o slot de assinatura", () => {
  const html = renderToStaticMarkup(createElement(TransactionDetail, {
    tx: transaction,
    privy: true,
    action: "slot-de-assinatura",
    reservationSessionKey: "privy:a@example.test:0",
  }));
  assert.match(html, /slot-de-assinatura/);
  assert.match(html, /Comprovante privado da reserva/);
  assert.match(html, /Operação \(tx\.id\)/);
  assert.match(html, new RegExp(operationA));
  assert.ok(html.indexOf("slot-de-assinatura") < html.indexOf("Comprovante privado da reserva"));

  const withoutKey = renderToStaticMarkup(createElement(TransactionDetail, { tx: transaction, privy: false }));
  assert.doesNotMatch(withoutKey, /Comprovante privado da reserva/);
});

test("erro usa alerta e não vira certificado; clipboard reporta sucesso e falha", () => {
  const error = view(stateWith(null, { error: "O servidor devolveu um comprovante de reserva inválido." }));
  assert.match(error, /role="alert"/);
  assert.match(error, /inválido/);
  assert.doesNotMatch(error, /Certificado pronto/);

  const copied = view(stateWith(readyFor(operationA)), "copied");
  assert.match(copied, /Comando copiado\./);
  assert.match(copied, /role="status"/);

  const failed = view(stateWith(readyFor(operationA)), "failed");
  assert.match(failed, /Não foi possível copiar o comando/);
  assert.match(failed, /role="alert"/);
  assert.match(copied, new RegExp(reservationCliGuidance(operationA).split("\n")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("a consulta mantém o controle de atualização disponível para o foco do teclado", () => {
  const html = view(stateWith(null, { activity: "loading" }));
  assert.match(html, /<button[^>]*>Atualizar estado<\/button>/);
});

test("o comando copiado usa uma única linha compatível com bash e PowerShell", () => {
  const command = reservationCliGuidance(operationA);
  assert.equal(command.includes("\n"), false);
  assert.equal(command.includes("\\"), false);
  assert.match(command, /--certificate \S+ --trusted-public-key \S+ --expected \S+$/);
});
