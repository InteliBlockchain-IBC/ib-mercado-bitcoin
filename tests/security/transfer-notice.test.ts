import { test } from "vitest";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FlashMessages } from "../../src/components/layout/flash-messages.tsx";
import { TransactionDetail } from "../../src/components/activity/transaction-detail.tsx";
import { StatusBadge } from "../../src/components/activity/status-badge.tsx";
import { CurrentOperation } from "../../src/components/transfer/current-operation.tsx";
import type { BridgeState, Transaction } from "../../src/lib/domain/contracts.ts";
import { currentOperationNotice, refundReleased, transferNotice } from "../../src/lib/client/transfer-notice.ts";

const KEY = "notice-key-0001";

function stateWith(overrides: Partial<Transaction> = {}): BridgeState {
  const transaction: Transaction = {
    id: "tx-1",
    direction: "mb_to_wallet",
    amount: "1.00",
    amountMicros: "1000000",
    status: "processing",
    simulationOutcome: "confirmed",
    simulationId: "sim_1",
    hash: null,
    txHash: null,
    explorerUrl: null,
    userOpHash: null,
    fromAddress: null,
    toAddress: null,
    amountUnits: null,
    signatureRequest: null,
    failureReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    settlesAt: "2026-01-01T00:00:00.000Z",
    submittedAt: null,
    settledAt: null,
    idempotencyKey: KEY,
    ...overrides,
  };
  return {
    mode: "simulated",
    privyAppId: null,
    sessionId: null,
    snapshot: { accountId: "notice-account", revision: "0" },
    network: { name: "Sepolia", chainId: 11155111, connectedChainId: 11155111 },
    user: { email: "notice@example.com" },
    wallet: { active: true, address: null, ownerAddress: null, simulated: true, smartAccount: null },
    balances: {
      custodialAvailable: "10.00",
      custodialReserved: "0.00",
      walletAvailable: "0.00",
      walletReserved: "0.00",
      walletRemainderMicros: "0",
      custodialRemainderMicros: "0",
      total: "10.00",
    },
    transactions: [transaction],
    reconciliation: { balanced: true, initialMicros: "10000000", currentMicros: "10000000", differenceMicros: "0" },
  };
}

test("unknown nunca promete devolução", () => {
  const notice = transferNotice(stateWith({ status: "unknown", failureReason: "Observação pendente: RPC fora do ar." }), KEY);
  assert.match(notice, /reservad/i);
  assert.doesNotMatch(notice, /devolv|voltou|estorn/i);
  assert.doesNotMatch(notice, /reconsulta|consulta continua/i);
});

test("failed só fala em saldo liberado quando a liquidação marcou settledAt", () => {
  const settled = transferNotice(stateWith({ status: "failed", settledAt: "2026-01-01T00:01:00.000Z" }), KEY);
  assert.match(settled, /voltou ao saldo de origem/i);

  const unsettled = transferNotice(stateWith({ status: "failed", settledAt: null }), KEY);
  assert.match(unsettled, /concilia/i);
  assert.doesNotMatch(unsettled, /voltou/i);
});

test("submitted diferencia transação da tesouraria de UserOperation", () => {
  const treasury = transferNotice(stateWith({ status: "submitted", direction: "mb_to_wallet" }), KEY);
  assert.match(treasury, /tesouraria/i);
  assert.doesNotMatch(treasury, /UserOperation/);

  const userOperation = transferNotice(stateWith({ status: "submitted", direction: "wallet_to_mb" }), KEY);
  assert.match(userOperation, /UserOperation/);
  assert.doesNotMatch(userOperation, /tesouraria/i);
});

test("resposta sem a operação da Idempotency-Key não presume sucesso", () => {
  const notice = transferNotice(stateWith(), "outra-chave-0001");
  assert.match(notice, /acompanhe o estado/i);
  assert.doesNotMatch(notice, /registrad|reservad|voltou|confirmad/i);
});

test("processing simulado preserva o aviso da simulação", () => {
  const notice = transferNotice(stateWith({ status: "processing" }), KEY);
  assert.match(notice, /simula/i);
  assert.match(notice, /reservad/i);
});

test("aguardando assinatura mantém a reserva e pede a assinatura", () => {
  const notice = transferNotice(stateWith({ status: "awaiting_user_signature", direction: "wallet_to_mb" }), KEY);
  assert.match(notice, /reservad/i);
  assert.match(notice, /assine/i);
});

test("refundReleased exige failed com settledAt", () => {
  assert.equal(refundReleased(stateWith({ status: "failed", settledAt: "2026-01-01T00:01:00.000Z" }).transactions[0]), true);
  assert.equal(refundReleased(stateWith({ status: "failed", settledAt: null }).transactions[0]), false);
  assert.equal(refundReleased(stateWith({ status: "unknown", settledAt: "2026-01-01T00:01:00.000Z" }).transactions[0]), false);
  assert.equal(refundReleased(stateWith({ status: "confirmed", settledAt: "2026-01-01T00:01:00.000Z" }).transactions[0]), false);
});

test("operação atual diferencia submitted por sentido", () => {
  const treasury = currentOperationNotice(stateWith({ status: "submitted", direction: "mb_to_wallet" }).transactions[0], true);
  assert.match(treasury, /tesouraria/i);
  assert.doesNotMatch(treasury, /UserOperation/);

  const userOperation = currentOperationNotice(stateWith({ status: "submitted", direction: "wallet_to_mb" }).transactions[0], true);
  assert.match(userOperation, /UserOperation/);
  assert.doesNotMatch(userOperation, /tesouraria/i);
});

test("operação atual só indica devolução quando failed com settledAt", () => {
  const released = currentOperationNotice(stateWith({ status: "failed", settledAt: "2026-01-01T00:01:00.000Z" }).transactions[0], true);
  assert.match(released, /voltou à origem/i);

  const unresolved = currentOperationNotice(stateWith({ status: "failed", settledAt: null }).transactions[0], true);
  assert.match(unresolved, /concilia/i);
  assert.doesNotMatch(unresolved, /voltou/i);
});

test("operação atual não promete devolução em unknown", () => {
  const notice = currentOperationNotice(stateWith({ status: "unknown" }).transactions[0], true);
  assert.match(notice, /reservad/i);
  assert.doesNotMatch(notice, /devolv|voltou|estorn/i);
  assert.doesNotMatch(notice, /reconsulta|consulta continua/i);
});

test("resposta confirmada informa liquidação e preparação Privy mantém a reserva", () => {
  assert.match(transferNotice(stateWith({ status: "confirmed" }), KEY), /confirmada.*saldos/);
  const state = { ...stateWith({ status: "processing" }), mode: "privy" as const };
  assert.match(transferNotice(state, KEY), /reservado até a conclusão/);
  assert.doesNotMatch(transferNotice(state, KEY), /simula/i);
});

test("operação atual cobre assinatura, preparo em ambos os modos e confirmação", () => {
  const notice = (status: Transaction["status"], privy = true) =>
    currentOperationNotice(stateWith({ status }).transactions[0], privy);
  assert.match(notice("awaiting_user_signature"), /Assine no navegador/);
  assert.match(notice("processing"), /preparação.*sem comprovação de envio/);
  assert.match(notice("processing", false), /janela de simulação/);
  assert.match(notice("confirmed"), /saldos foram atualizados/);
  assert.match(notice("unknown", false), /segue reservado/);
});

test("aviso informativo não usa aparência de sucesso para falha ou indeterminação", () => {
  for (const status of ["failed", "unknown"] as const) {
    const notice = transferNotice(stateWith({ status }), KEY);
    const html = renderToStaticMarkup(createElement(FlashMessages, {
      error: "", notice, onDismissError: () => {}, onDismissNotice: () => {},
    }));
    assert.match(html, /message-notice/);
    assert.doesNotMatch(html, /message-success/);
    assert.match(html, /aria-live=\"polite\"/);
  }
});

test("erro mantém alerta acessível e textos externos são escapados", () => {
  const html = renderToStaticMarkup(createElement(FlashMessages, {
    error: "<script>erro</script>", notice: "", onDismissError: () => {}, onDismissNotice: () => {},
  }));
  assert.match(html, /message-error/);
  assert.match(html, /role=\"alert\"/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("a palavra voltou em erro de conexão não esconde a devolução já liquidada", () => {
  const tx = stateWith({ status: "failed", settledAt: "2026-01-01T00:01:00.000Z", failureReason: "A conexão voltou após timeout." }).transactions[0];
  const html = renderToStaticMarkup(createElement(TransactionDetail, { tx, privy: true }));
  assert.match(html, /O valor reservado voltou ao saldo de origem/);
  const unsettled = renderToStaticMarkup(createElement(TransactionDetail, { tx: { ...tx, settledAt: null }, privy: true }));
  assert.doesNotMatch(unsettled, /O valor reservado voltou ao saldo de origem/);
});

test("detalhe indeterminado mantém reserva sem prometer reconsulta automática de legado", () => {
  const tx = stateWith({ status: "unknown" }).transactions[0];
  const html = renderToStaticMarkup(createElement(TransactionDetail, { tx, privy: true }));
  assert.match(html, /reservado/);
  assert.doesNotMatch(html, /reconsulta|consulta continua/i);
});

test("badge indeterminado não promete reconsulta automática", () => {
  const transaction = stateWith({ status: "unknown" }).transactions[0];
  const html = renderToStaticMarkup(createElement(StatusBadge, { transaction, privy: true }));
  assert.match(html, /Indeterminada/);
  assert.doesNotMatch(html, /reconsult/i);
});

test("badges mantêm tons terminais e distinguem submissão de tesouraria e UserOperation", () => {
  for (const status of ["processing", "awaiting_user_signature", "confirmed", "failed"] as const) {
    const transaction = stateWith({ status }).transactions[0];
    const html = renderToStaticMarkup(createElement(StatusBadge, { transaction }));
    assert.match(html, new RegExp(`status-${status === "confirmed" || status === "failed" ? status : "processing"}`));
  }
  for (const direction of ["mb_to_wallet", "wallet_to_mb"] as const) {
    const transaction = stateWith({ status: "submitted", direction }).transactions[0];
    const html = renderToStaticMarkup(createElement(StatusBadge, { transaction, privy: true }));
    assert.match(html, direction === "mb_to_wallet" ? /tesouraria/ : /UserOperation/);
  }
  assert.match(renderToStaticMarkup(createElement(StatusBadge, { transaction: stateWith({ status: "unknown" }).transactions[0] })), /Aguardando rede/);
});

test("operação atual preserva estado vazio, simulado e referências on-chain sem prometer blockchain no simulado", () => {
  const empty = renderToStaticMarkup(createElement(CurrentOperation, { transaction: undefined, privyMode: false }));
  assert.match(empty, /Inicie uma transferência/);
  const transaction = stateWith().transactions[0];
  const simulated = renderToStaticMarkup(createElement(CurrentOperation, { transaction, privyMode: false }));
  assert.match(simulated, /Simulada · sem registro on-chain/);
  const hash = `0x${"12".repeat(32)}`;
  for (const reference of [{ txHash: hash }, { hash }, { userOpHash: hash }, {}]) {
    const html = renderToStaticMarkup(createElement(CurrentOperation, { transaction: { ...transaction, ...reference }, privyMode: true }));
    assert.match(html, /Sepolia|0x121212/);
  }
  const linked = renderToStaticMarkup(createElement(CurrentOperation, {
    transaction: { ...transaction, explorerUrl: `https://sepolia.etherscan.io/tx/${hash}` }, privyMode: true,
  }));
  assert.match(linked, /Ver no explorador/);
  assert.match(linked, /rel=\"noreferrer\"/);
});

test("detalhe preserva contexto de envio, link, ação e frase de devolução já presente", () => {
  const transaction = stateWith({ status: "submitted" }).transactions[0];
  for (const direction of ["mb_to_wallet", "wallet_to_mb"] as const) {
    const html = renderToStaticMarkup(createElement(TransactionDetail, { tx: { ...transaction, direction }, privy: true }));
    assert.match(html, direction === "mb_to_wallet" ? /tesouraria/ : /UserOperation registrada/);
  }
  const known = { ...transaction, status: "failed" as const, settledAt: "2026-01-01T00:01:00.000Z", failureReason: "O valor reservado foi devolvido." };
  const html = renderToStaticMarkup(createElement(TransactionDetail, {
    tx: { ...known, explorerUrl: "https://sepolia.etherscan.io/tx/example" }, privy: false,
    action: createElement("span", null, "Ação disponível"),
  }));
  assert.match(html, /O valor reservado foi devolvido/);
  assert.doesNotMatch(html, /O valor reservado voltou ao saldo de origem/);
  assert.match(html, /Ação disponível/);
  assert.match(html, /Ver no explorador/);
  assert.match(renderToStaticMarkup(createElement(TransactionDetail, { tx: transaction, privy: false })), /Simulada · sem registro on-chain/);
});

test.each([
  ["queued", "unknown", /fila/i],
  ["attempted", "unknown", /tentativa registrada/i],
  ["acknowledged", "submitted", /ACK recebido/i],
  ["acknowledged", "unknown", /ACK recebido/i],
] as const)("UI distingue %s de liquidação financeira (%s)", (broadcastState, status, evidence) => {
  const state = stateWith({
    status, broadcastState, txHash: `0x${"31".repeat(32)}`,
    submittedAt: "2026-01-01T00:00:00.000Z",
  });
  state.mode = "privy";
  state.balances.custodialAvailable = "9.00";
  state.balances.custodialReserved = "1.00";
  const tx = state.transactions[0];
  for (const text of [
    transferNotice(state, KEY), currentOperationNotice(tx, true),
    renderToStaticMarkup(createElement(StatusBadge, { transaction: tx, privy: true })),
    renderToStaticMarkup(createElement(TransactionDetail, { tx, privy: true })),
  ]) {
    assert.match(text, evidence);
    assert.doesNotMatch(text, /foi enviada|entregue ao bundler|já propagada|saldo.*atualizado|voltou à origem/i);
  }
});

test.each(["confirmed", "failed"] as const)("evidência independente é distinta de ACK no estado %s", (status) => {
  const tx = stateWith({
    status, broadcastState: "observed", txHash: `0x${"32".repeat(32)}`,
    settledAt: "2026-01-01T00:01:00.000Z",
  }).transactions[0];
  for (const html of [
    renderToStaticMarkup(createElement(StatusBadge, { transaction: tx, privy: true })),
    renderToStaticMarkup(createElement(TransactionDetail, { tx, privy: true })),
  ]) {
    assert.match(html, /independente/i);
    assert.doesNotMatch(html, /ACK recebido/i);
  }
});

test("registro legado sem evidência não é apresentado como envio comprovado", () => {
  const state = stateWith({ status: "submitted", broadcastState: null, txHash: `0x${"33".repeat(32)}` });
  state.mode = "privy";
  const tx = state.transactions[0];
  for (const text of [
    transferNotice(state, KEY), currentOperationNotice(tx, true),
    renderToStaticMarkup(createElement(TransactionDetail, { tx, privy: true })),
  ]) {
    assert.match(text, /registrad/i);
    assert.doesNotMatch(text, /enviada|entregue ao bundler|Registro na blockchain/i);
  }
});
