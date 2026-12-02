import { test } from "vitest";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PrivateProofPanelView } from "../../src/components/security/private-proof-panel.tsx";
import {
  formatMicros,
  formatPublicTotal,
  generatePrivateProof,
  initialPrivateProofState,
  parseProofResponse,
  parseSnapshotResponse,
  parseVerificationResponse,
  tamperProofBase64,
  testTamperedPrivateProof,
  verifyPrivateProof,
} from "../../src/lib/client/private-proof-view.ts";
import type {
  ExpectedSnapshot,
  PrivateProof,
  PrivateProofApi,
  PrivateProofState,
} from "../../src/lib/client/private-proof-view.ts";

const expected: ExpectedSnapshot = {
  schema: "mbwb.private.snapshot.v1",
  snapshotId: "000102030405060708090a0b0c0d0e0f",
  environment: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  totalMicros: "10000000000",
  commitment: "9cb51db05c1afc4672109b675ef84cc1afcd5ae6f0c07529e023d4a3b62525bc",
};

const proofBytes = Buffer.alloc(8768, 7);
const proofEnvelope: PrivateProof = {
  schema: "mbwb.private.proof.v1",
  protocol: "ultrahonk-evm-zk",
  circuitDigest: "a".repeat(64),
  verificationKeyDigest: "b".repeat(64),
  publicInputs: Array.from({ length: 81 }, (_, index) => `0x${index.toString(16).padStart(64, "0")}`),
  proof: proofBytes.toString("base64"),
};
const proofResult = { proof: proofEnvelope, proveMs: 1234, proofBytes: 8768 };
const reference = { expected, capturedAt: "2026-11-30T12:00:00.000Z" };

function view(overrides: Partial<PrivateProofState> = {}): PrivateProofState {
  return { ...initialPrivateProofState, ...overrides };
}

function render(state: PrivateProofState): string {
  return renderToStaticMarkup(createElement(PrivateProofPanelView, {
    state,
    onGenerate: () => {},
    onVerify: () => {},
    onTestTamper: () => {},
  }));
}

function apiWith(overrides: Partial<PrivateProofApi> = {}): PrivateProofApi {
  return {
    snapshot: async () => ({ expected, capturedAt: reference.capturedAt }),
    prove: async () => proofResult,
    verify: async () => ({ valid: false, checkedAt: "2026-11-30T12:00:01.000Z" }),
    ...overrides,
  };
}

test("adulteração altera exatamente um byte sem mutar a prova original", () => {
  const original = proofEnvelope.proof;
  const tampered = tamperProofBase64(original);
  assert.notEqual(tampered, original);
  assert.equal(original, proofEnvelope.proof);

  const before = Buffer.from(original, "base64");
  const after = Buffer.from(tampered, "base64");
  assert.equal(after.length, before.length);
  const changed = [...before].flatMap((byte, index) => byte === after[index] ? [] : [index]);
  assert.deepEqual(changed, [0]);
});

test("aceita o contrato público e descarta campos privados extras", () => {
  const parsedReference = parseSnapshotResponse({
    expected: { ...expected, witness: { salt: "segredo" } },
    capturedAt: reference.capturedAt,
    extra: true,
  });
  assert.deepEqual(parsedReference.expected, expected);
  assert.equal("witness" in parsedReference.expected, false);

  const parsedProof = parseProofResponse({
    ...proofResult,
    proof: { ...proofEnvelope, witness: { salt: "segredo" } },
    extra: true,
  });
  assert.deepEqual(parsedProof.proof, proofEnvelope);
  assert.equal(JSON.stringify(parsedProof).includes("segredo"), false);

  const parsedVerification = parseVerificationResponse({ valid: true, checkedAt: reference.capturedAt, extra: true });
  assert.deepEqual(parsedVerification, { valid: true, checkedAt: reference.capturedAt });
});

test("rejeita respostas fora do contrato antes de usar o resultado", () => {
  for (const value of [
    null,
    {},
    { expected: { ...expected, snapshotId: "curto" }, capturedAt: reference.capturedAt },
    { expected, capturedAt: "ontem" },
  ]) {
    assert.throws(() => parseSnapshotResponse(value), /referência de snapshot inválida/i);
  }

  for (const value of [
    null,
    {},
    { ...proofResult, proof: { ...proofEnvelope, schema: "outra" } },
    { ...proofResult, proof: { ...proofEnvelope, protocol: "evm-no-zk" } },
    { ...proofResult, proof: { ...proofEnvelope, circuitDigest: "x" } },
    { ...proofResult, proof: { ...proofEnvelope, publicInputs: proofEnvelope.publicInputs.slice(1) } },
    { ...proofResult, proof: { ...proofEnvelope, proof: Buffer.alloc(8767).toString("base64") } },
    { ...proofResult, proofBytes: 8767 },
    { ...proofResult, proveMs: -1 },
  ]) {
    assert.throws(() => parseProofResponse(value), /prova inválida/i);
  }

  for (const value of [null, {}, { valid: "true", checkedAt: reference.capturedAt }, { valid: true, checkedAt: "agora" }]) {
    assert.throws(() => parseVerificationResponse(value), /verificação inválida/i);
  }
});

test("recusa base64 não canônico mesmo quando decodifica para os mesmos bytes", () => {
  const nonCanonical = `${proofEnvelope.proof.slice(0, -4)}Bwd=`;
  assert.deepEqual(Buffer.from(nonCanonical, "base64"), Buffer.from(proofEnvelope.proof, "base64"));
  assert.throws(() => parseProofResponse({ ...proofResult, proof: { ...proofEnvelope, proof: nonCanonical } }), /prova inválida/i);
});

test("captura a referência antes de pedir a prova e usa o snapshot capturado", async () => {
  const calls: string[] = [];
  const api = apiWith({
    snapshot: async () => {
      calls.push("snapshot");
      return { expected, capturedAt: reference.capturedAt };
    },
    prove: async (snapshotId) => {
      calls.push(`prove:${snapshotId}`);
      return proofResult;
    },
  });

  const generated = await generatePrivateProof(api, undefined, (captured) => {
    calls.push(`reference:${captured.expected.snapshotId}`);
  });

  assert.deepEqual(calls, ["snapshot", `reference:${expected.snapshotId}`, `prove:${expected.snapshotId}`]);
  assert.deepEqual(generated.reference.expected, expected);
  assert.equal(generated.result.proofBytes, 8768);
});

test("falha na captura não solicita prova", async () => {
  let proved = false;
  const api = apiWith({
    snapshot: async () => { throw new Error("captura falhou"); },
    prove: async () => { proved = true; return proofResult; },
  });

  await assert.rejects(() => generatePrivateProof(api), /captura falhou/);
  assert.equal(proved, false);
});

test("verificação e adulteração mantêm a mesma referência pública", async () => {
  const calls: Array<{ proof: PrivateProof; expected: ExpectedSnapshot }> = [];
  const api = apiWith({
    verify: async (proof, sentExpected) => {
      calls.push({ proof, expected: sentExpected });
      return { valid: calls.length === 1, checkedAt: reference.capturedAt };
    },
  });

  const verification = await verifyPrivateProof(api, reference, proofResult);
  assert.equal(verification.valid, true);

  const tampered = await testTamperedPrivateProof(api, reference, proofResult);
  assert.equal(tampered.verification.valid, false);

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].expected, expected);
  assert.deepEqual(calls[1].expected, expected);
  assert.equal(calls[0].proof.proof, proofEnvelope.proof);
  assert.notEqual(calls[1].proof.proof, proofEnvelope.proof);
  assert.equal(proofEnvelope.proof, proofResult.proof.proof);
});

test("total público é exibido em Mock USDC e em micros", () => {
  assert.equal(formatPublicTotal("10000000000"), "10.000,00");
  assert.equal(formatMicros("10000000000"), "10.000.000.000");
});

test("estado vazio explica o retrato pontual e mantém ações dependentes desabilitadas", () => {
  const html = render(view());
  assert.match(html, /Nenhuma prova gerada nesta sessão/);
  assert.match(html, /Gerar prova/);
  assert.match(html, /Retrato pontual/);
  assert.match(html, /Origem/);
  assert.match(html, /Histórico/);
  assert.match(html, /Solvência/);
  assert.match(html, /<button[^>]*disabled[^>]*>Verificar prova<\/button>/);
  assert.match(html, /<button[^>]*disabled[^>]*>Testar adulteração<\/button>/);
  assert.doesNotMatch(html, /witness|salt|buckets|remainders/i);
});

test("processamento usa status acessível e bloqueia cliques duplicados", () => {
  for (const activity of ["capturing", "generating"] as const) {
    const html = render(view({ activity }));
    assert.match(html, /role="status"/);
    assert.match(html, activity === "capturing" ? /Capturando a referência/ : /Gerando a prova/);
    assert.match(html, /<button[^>]*disabled[^>]*>Gerar prova<\/button>/);
  }

  for (const activity of ["verifying", "tampering"] as const) {
    const html = render(view({ activity, reference, result: proofResult }));
    assert.match(html, /role="status"/);
    assert.match(html, activity === "verifying" ? /Verificando a prova/ : /Testando a adulteração/);
    assert.match(html, /<button[^>]*disabled[^>]*>Gerar nova prova<\/button>/);
  }
});

test("prova gerada mostra referência pública, tempo e tamanho sem afirmar verificação", () => {
  const html = render(view({ reference, result: proofResult }));
  assert.match(html, /Prova gerada\. Ainda não verificada/);
  assert.match(html, new RegExp(expected.snapshotId));
  assert.match(html, new RegExp(expected.commitment));
  assert.match(html, /10\.000,00 Mock USDC/);
  assert.match(html, /10\.000\.000\.000 micros/);
  assert.match(html, /1234 ms/);
  assert.match(html, /8768 bytes/);
  assert.doesNotMatch(html, /Verificação válida|Verificação inválida/);
  assert.doesNotMatch(html, /witness|salt|buckets|remainders/i);
  assert.doesNotMatch(html, /<button[^>]*disabled[^>]*>Verificar prova<\/button>/);
});

test("verificação válida e inválida têm tons e anúncios diferentes", () => {
  const valid = render(view({
    reference,
    result: proofResult,
    verification: { valid: true, checkedAt: reference.capturedAt },
  }));
  assert.match(valid, /Verificação válida/);
  assert.match(valid, /private-proof-result valid/);
  assert.match(valid, /role="status"/);

  const invalid = render(view({
    reference,
    result: proofResult,
    verification: { valid: false, checkedAt: reference.capturedAt },
  }));
  assert.match(invalid, /Verificação inválida/);
  assert.match(invalid, /private-proof-result invalid/);
  assert.match(invalid, /role="alert"/);
});

test("adulteração rejeitada é sucesso da verificação, não da prova alterada", () => {
  const html = render(view({
    reference,
    result: proofResult,
    tamper: { valid: false, checkedAt: reference.capturedAt },
  }));
  assert.match(html, /Adulteração rejeitada/);
  assert.match(html, /private-proof-result tamper-rejected/);
  assert.doesNotMatch(html, /Falha de verificação/);
});

test("servidor aceitar prova adulterada é falha explícita, nunca sucesso", () => {
  const html = render(view({
    reference,
    result: proofResult,
    tamper: { valid: true, checkedAt: reference.capturedAt },
  }));
  assert.match(html, /Falha de verificação/);
  assert.match(html, /aceitou uma prova adulterada/);
  assert.match(html, /private-proof-result tamper-accepted/);
  assert.match(html, /role="alert"/);
  assert.doesNotMatch(html, /Adulteração rejeitada/);
  assert.doesNotMatch(html, /private-proof-result valid/);
});

test("erro HTTP ou de execução não conta como adulteração detectada", () => {
  const html = render(view({
    reference,
    result: proofResult,
    error: "A verificação falhou com HTTP 500.",
  }));
  assert.match(html, /role="alert"/);
  assert.match(html, /HTTP 500/);
  assert.doesNotMatch(html, /Adulteração rejeitada/);
  assert.doesNotMatch(html, /Adulteração detectada/);

  const failedCapture = render(view({ error: "Não foi possível capturar o snapshot." }));
  assert.match(failedCapture, /Não foi possível capturar o snapshot/);
  assert.doesNotMatch(failedCapture, /Nenhuma prova gerada/);
});

test("a interface não promete comprovar origem nem saldo atual", () => {
  const html = render(view({ reference, result: proofResult }));
  assert.match(html, /não mostra de onde vieram os fundos/);
  assert.match(html, /não cobre transferências anteriores/);
  assert.match(html, /não um saldo real ou garantia de saque/);
  assert.doesNotMatch(html, /comprova a origem dos fundos/i);
  assert.doesNotMatch(html, /saldo atual da conta/i);
});
