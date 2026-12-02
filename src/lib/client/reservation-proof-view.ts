import { callApi } from "@/lib/client/api";
import { formatAmount } from "@/lib/client/format";

/** Contrato público do comprovante de reserva. Nenhum módulo de servidor é importado aqui. */
export const RESERVATION_CERTIFICATE_SCHEMA = "mbwb.reservation.certificate.v1" as const;
export const RESERVATION_CERTIFICATE_PROTOCOL = "ultrahonk-evm-zk" as const;
export const RESERVATION_CERTIFICATE_MAX_BYTES = 57_344;

const RESERVATION_CONTEXT_SCHEMA = "mbwb.reservation.context.v1";
const RESERVATION_CHAIN_ID = "11155111";
const PROOF_BYTES_MAX = 32_768;
const MAX_INT64 = 9_223_372_036_854_775_807n;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const FIELD = /^0x[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UNSIGNED_INTEGER = /^(?:0|[1-9]\d*)$/;

const CERTIFICATE_KEYS = [
  "schema",
  "protocol",
  "context",
  "beforeCommitment",
  "afterCommitment",
  "keyId",
  "signature",
  "proof",
] as const;
const PROOF_KEYS = ["circuitDigest", "verificationKeyDigest", "publicInputs", "proof"] as const;

const INVALID_RESPONSE = "O servidor devolveu um comprovante de reserva inválido.";
const INVALID_CERTIFICATE = "O servidor devolveu um certificado de reserva inválido.";
const INVALID_OPERATION = "Operação inválida para consultar o comprovante de reserva.";

export type ReservationMode = "simulated" | "privy";

/** Campos comparáveis pelo avaliador; não incluem witness, saldos ou identidade da conta. */
export interface ReservationExpected {
  readonly ledgerId: string;
  readonly accountId: string;
  readonly operationId: string;
  readonly mode: ReservationMode;
  readonly amountMicros: string;
  readonly direction: 0 | 1;
}

export interface ReservationUnavailableResponse {
  readonly status: "unavailable";
}

export interface ReservationCapturedResponse {
  readonly status: "captured";
  readonly expected: ReservationExpected;
  readonly keyId: string;
}

export interface ReservationReadyResponse {
  readonly status: "ready";
  readonly expected: ReservationExpected;
  readonly keyId: string;
  /** JSON canônico do envelope, seguido de um único LF. */
  readonly certificate: string;
  readonly certificateBytes: number;
}

export type ReservationProofResponse =
  | ReservationUnavailableResponse
  | ReservationCapturedResponse
  | ReservationReadyResponse;

export type ReservationProofActivity = "loading" | "generating" | null;

export interface ReservationProofState {
  readonly activity: ReservationProofActivity;
  readonly response: ReservationProofResponse | null;
  readonly error: string;
}

export const initialReservationProofState: ReservationProofState = {
  activity: null,
  response: null,
  error: "",
};

function invalid(message: string): never {
  throw new Error(message);
}

function record(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(message);
  return value as Record<string, unknown>;
}

function text(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0) return invalid(message);
  return value;
}

function uuid(value: unknown, message: string): string {
  const parsed = text(value, message);
  if (!UUID.test(parsed)) return invalid(message);
  return parsed;
}

function hex64(value: unknown, message: string): string {
  const parsed = text(value, message);
  if (!HEX_64.test(parsed)) return invalid(message);
  return parsed;
}

function decimal(value: unknown, maximum: bigint, positive: boolean, message: string): string {
  const parsed = text(value, message);
  if (parsed.length > 19 || !UNSIGNED_INTEGER.test(parsed)) return invalid(message);
  const number = BigInt(parsed);
  if (number > maximum || (positive && number === 0n)) return invalid(message);
  return parsed;
}

function mode(value: unknown, message: string): ReservationMode {
  if (value !== "simulated" && value !== "privy") return invalid(message);
  return value;
}

function direction(value: unknown, message: string): 0 | 1 {
  if (value !== 0 && value !== 1) return invalid(message);
  return value;
}

function address(value: unknown, message: string): string {
  if (typeof value !== "string" || !ADDRESS.test(value)) return invalid(message);
  return value;
}

function canonicalBase64(value: unknown, length: number | null, message: string): string {
  if (typeof value !== "string" || !BASE64.test(value)) return invalid(message);
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return invalid(message);
  }
  if (btoa(binary) !== value) return invalid(message);
  if (length === null) {
    if (binary.length < 1 || binary.length > PROOF_BYTES_MAX) return invalid(message);
  } else if (binary.length !== length) {
    return invalid(message);
  }
  return value;
}

function parseExpected(value: unknown, operationId?: string): ReservationExpected {
  const data = record(value, INVALID_RESPONSE);
  const parsed: ReservationExpected = {
    ledgerId: uuid(data.ledgerId, INVALID_RESPONSE),
    accountId: uuid(data.accountId, INVALID_RESPONSE),
    operationId: uuid(data.operationId, INVALID_RESPONSE),
    mode: mode(data.mode, INVALID_RESPONSE),
    amountMicros: decimal(data.amountMicros, MAX_INT64, true, INVALID_RESPONSE),
    direction: direction(data.direction, INVALID_RESPONSE),
  };
  if (BigInt(parsed.amountMicros) % 10_000n !== 0n) return invalid(INVALID_RESPONSE);
  if (operationId !== undefined && parsed.operationId !== operationId) return invalid(INVALID_RESPONSE);
  return parsed;
}

export function parseReservationExpected(value: unknown, operationId?: string): ReservationExpected {
  return parseExpected(value, operationId);
}

function parseContext(value: unknown, expected: ReservationExpected): readonly unknown[] {
  if (!Array.isArray(value) || value.length !== 15) return invalid(INVALID_CERTIFICATE);
  const context = value as readonly unknown[];
  if (context[0] !== RESERVATION_CONTEXT_SCHEMA || context[5] !== RESERVATION_CHAIN_ID) {
    return invalid(INVALID_CERTIFICATE);
  }
  const ledgerId = uuid(context[1], INVALID_CERTIFICATE);
  const accountId = uuid(context[2], INVALID_CERTIFICATE);
  const operationId = uuid(context[3], INVALID_CERTIFICATE);
  const contextMode = mode(context[4], INVALID_CERTIFICATE);
  if (ledgerId !== expected.ledgerId || accountId !== expected.accountId
    || operationId !== expected.operationId || contextMode !== expected.mode) {
    return invalid(INVALID_CERTIFICATE);
  }
  address(context[6], INVALID_CERTIFICATE);
  if (contextMode === "simulated") {
    if (context[7] !== null || context[8] !== null || context[9] !== null) return invalid(INVALID_CERTIFICATE);
  } else {
    address(context[7], INVALID_CERTIFICATE);
    address(context[8], INVALID_CERTIFICATE);
    address(context[9], INVALID_CERTIFICATE);
  }
  const amountCents = decimal(context[10], MAX_INT64 / 10_000n, true, INVALID_CERTIFICATE);
  const amountMicros = decimal(context[11], MAX_INT64, true, INVALID_CERTIFICATE);
  if (BigInt(amountCents) * 10_000n !== BigInt(amountMicros) || amountMicros !== expected.amountMicros) {
    return invalid(INVALID_CERTIFICATE);
  }
  if (direction(context[12], INVALID_CERTIFICATE) !== expected.direction) return invalid(INVALID_CERTIFICATE);
  decimal(context[13], BigInt(Number.MAX_SAFE_INTEGER), false, INVALID_CERTIFICATE);
  decimal(context[14], MAX_INT64, true, INVALID_CERTIFICATE);
  return context;
}

export interface ParsedReservationCertificate {
  readonly certificate: string;
  readonly bytes: number;
}

/**
 * Aceita somente o envelope público canônico com um LF final. A validação criptográfica
 * continua no servidor e na CLI; aqui o objetivo é recusar bytes ambíguos antes de exibir
 * ou baixar um arquivo.
 */
export function parseReservationCertificateText(
  value: unknown,
  expected: ReservationExpected,
  keyId: string,
): ParsedReservationCertificate {
  const certificate = text(value, INVALID_CERTIFICATE);
  const bytes = new TextEncoder().encode(certificate).length;
  if (bytes > RESERVATION_CERTIFICATE_MAX_BYTES) return invalid(INVALID_CERTIFICATE);
  if (!certificate.endsWith("\n") || certificate.endsWith("\n\n")) return invalid(INVALID_CERTIFICATE);
  const body = certificate.slice(0, -1);
  if (body.length === 0 || body.includes("\r")) return invalid(INVALID_CERTIFICATE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return invalid(INVALID_CERTIFICATE);
  }
  const data = record(parsed, INVALID_CERTIFICATE);
  if (JSON.stringify(Object.keys(data)) !== JSON.stringify(CERTIFICATE_KEYS)) {
    return invalid(INVALID_CERTIFICATE);
  }
  if (data.schema !== RESERVATION_CERTIFICATE_SCHEMA || data.protocol !== RESERVATION_CERTIFICATE_PROTOCOL) {
    return invalid(INVALID_CERTIFICATE);
  }
  if (hex64(data.keyId, INVALID_CERTIFICATE) !== keyId) return invalid(INVALID_CERTIFICATE);
  const context = parseContext(data.context, expected);
  hex64(data.beforeCommitment, INVALID_CERTIFICATE);
  hex64(data.afterCommitment, INVALID_CERTIFICATE);
  canonicalBase64(data.signature, 64, INVALID_CERTIFICATE);

  const proof = record(data.proof, INVALID_CERTIFICATE);
  if (JSON.stringify(Object.keys(proof)) !== JSON.stringify(PROOF_KEYS)) return invalid(INVALID_CERTIFICATE);
  hex64(proof.circuitDigest, INVALID_CERTIFICATE);
  hex64(proof.verificationKeyDigest, INVALID_CERTIFICATE);
  const publicInputs = proof.publicInputs;
  if (!Array.isArray(publicInputs) || publicInputs.length !== 100
    || !publicInputs.every((item) => typeof item === "string" && FIELD.test(item))) {
    return invalid(INVALID_CERTIFICATE);
  }
  const fields = [context[10], context[11], context[14], context[12]]
    .map((item) => `0x${BigInt(String(item)).toString(16).padStart(64, "0")}`);
  if (!fields.every((item, index) => publicInputs[96 + index] === item)) return invalid(INVALID_CERTIFICATE);
  canonicalBase64(proof.proof, null, INVALID_CERTIFICATE);
  if (JSON.stringify(data) !== body) return invalid(INVALID_CERTIFICATE);
  return { certificate, bytes };
}

export function parseReservationProofResponse(
  value: unknown,
  operationId: string,
): ReservationProofResponse {
  if (!UUID.test(operationId)) return invalid(INVALID_OPERATION);
  const data = record(value, INVALID_RESPONSE);
  if (data.status === "unavailable") return { status: "unavailable" };
  const expected = parseExpected(data.expected, operationId);
  const keyId = hex64(data.keyId, INVALID_RESPONSE);
  if (data.status === "captured") return { status: "captured", expected, keyId };
  if (data.status === "ready") {
    const parsed = parseReservationCertificateText(data.certificate, expected, keyId);
    return {
      status: "ready",
      expected,
      keyId,
      certificate: parsed.certificate,
      certificateBytes: parsed.bytes,
    };
  }
  return invalid(INVALID_RESPONSE);
}

export function reservationProofEndpoint(operationId: string): string {
  if (!UUID.test(operationId)) throw new Error(INVALID_OPERATION);
  return `/api/security/reservations/${operationId}`;
}

export interface ReservationProofApi {
  read(operationId: string, signal?: AbortSignal): Promise<unknown>;
  prove(operationId: string, signal?: AbortSignal): Promise<unknown>;
}

/** Cliente HTTP autenticado; a prova é gerada no servidor, nunca no navegador. */
export function createReservationProofApi(): ReservationProofApi {
  return {
    read: (operationId, signal) => callApi(reservationProofEndpoint(operationId), { method: "GET", signal }),
    prove: (operationId, signal) => callApi(`${reservationProofEndpoint(operationId)}/prove`, {
      method: "POST",
      body: "{}",
      signal,
    }),
  };
}

export interface ReservationProofFile {
  readonly filename: string;
  readonly content: string;
  readonly mime: string;
}

export type ReservationProofSave = (file: ReservationProofFile) => void;

export interface ReservationProofSessionOptions {
  readonly operationId: string;
  /** Identidade e geração da sessão; uma troca cria outra sessão e descarta a anterior. */
  readonly sessionKey: string;
  readonly api: ReservationProofApi;
  readonly save: ReservationProofSave;
}

export interface ReservationProofSession {
  getSnapshot(): ReservationProofState;
  subscribe(listener: () => void): () => void;
  start(): void;
  destroy(): void;
  refresh(): Promise<void>;
  generate(): Promise<void>;
  downloadCertificate(): void;
  downloadExpected(): void;
}

export function reservationExpectedFilename(operationId: string): string {
  return `${operationId}.expected.json`;
}

export function reservationCertificateFilename(operationId: string): string {
  return `${operationId}.certificate.json`;
}

export function serializeReservationExpected(expected: ReservationExpected): string {
  return `${JSON.stringify(expected)}\n`;
}

export function reservationCliGuidance(operationId: string): string {
  return [
    "node experiments/private-reservation/scripts/cli.mjs verify",
    `--certificate ${reservationCertificateFilename(operationId)}`,
    "--trusted-public-key CAMINHO_DA_CHAVE_PUBLICA.pem",
    `--expected ${reservationExpectedFilename(operationId)}`,
  ].join(" ");
}

/** Micros para o valor em Mock USDC, com duas casas. */
export function formatReservationAmount(amountMicros: string): string {
  if (!UNSIGNED_INTEGER.test(amountMicros) || amountMicros.length > 19) return amountMicros;
  const cents = BigInt(amountMicros) / 10_000n;
  return formatAmount(`${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`);
}

export function formatReservationMicros(amountMicros: string): string {
  if (!UNSIGNED_INTEGER.test(amountMicros)) return amountMicros;
  return amountMicros.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

export const reservationModeLabels: Record<ReservationMode, string> = {
  simulated: "Simulado",
  privy: "Privy · Sepolia",
};

export const reservationDirectionLabels: Record<0 | 1, string> = {
  0: "Conta MB para wallet",
  1: "Wallet para conta MB",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/**
 * Uma instância atende exatamente um par operação/sessão. Requisições antigas são abortadas
 * e descartadas por sequência; download usa somente o par capturado nesta instância.
 */
export function createReservationProofSession(options: ReservationProofSessionOptions): ReservationProofSession {
  const { operationId, sessionKey, api, save } = options;
  if (!UUID.test(operationId)) throw new Error(INVALID_OPERATION);
  if (sessionKey.length === 0) throw new Error("Sessão inválida para o comprovante de reserva.");

  let state: ReservationProofState = initialReservationProofState;
  const listeners = new Set<() => void>();
  let controller: AbortController | null = null;
  let sequence = 0;
  let active = false;
  let destroyed = false;

  const emit = (next: ReservationProofState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const begin = () => {
    controller?.abort();
    const next = new AbortController();
    controller = next;
    sequence += 1;
    return { id: sequence, controller: next };
  };

  const isCurrent = (id: number, candidate: AbortController) =>
    active && !destroyed && id === sequence && controller === candidate && !candidate.signal.aborted;

  const settle = (candidate: AbortController) => {
    if (controller === candidate) controller = null;
  };

  const load = async () => {
    const request = begin();
    emit({ activity: "loading", response: null, error: "" });
    try {
      const response = parseReservationProofResponse(
        await api.read(operationId, request.controller.signal),
        operationId,
      );
      if (!isCurrent(request.id, request.controller)) return;
      emit({ activity: null, response, error: "" });
    } catch (error) {
      if (!isCurrent(request.id, request.controller)) return;
      emit({
        activity: null,
        response: null,
        error: errorMessage(error, "Não foi possível consultar a captura desta reserva."),
      });
    } finally {
      settle(request.controller);
    }
  };

  const generate = async () => {
    if (!active || destroyed || state.activity !== null || state.response?.status !== "captured") return;
    const captured = state.response;
    const request = begin();
    emit({ activity: "generating", response: captured, error: "" });
    try {
      const response = parseReservationProofResponse(
        await api.prove(operationId, request.controller.signal),
        operationId,
      );
      if (!isCurrent(request.id, request.controller)) return;
      if (response.status !== "ready" || response.keyId !== captured.keyId
        || serializeReservationExpected(response.expected) !== serializeReservationExpected(captured.expected)) {
        throw new Error("O servidor devolveu um comprovante que não corresponde à captura exibida.");
      }
      emit({ activity: null, response, error: "" });
    } catch (error) {
      if (!isCurrent(request.id, request.controller)) return;
      emit({
        activity: null,
        response: captured,
        error: errorMessage(error, "Não foi possível gerar o comprovante. Tente novamente."),
      });
    } finally {
      settle(request.controller);
    }
  };

  const saveCurrent = (file: ReservationProofFile) => {
    if (!active || destroyed) return;
    try {
      save(file);
    } catch (error) {
      emit({
        ...state,
        error: errorMessage(error, "Não foi possível iniciar o download."),
      });
    }
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      active = true;
      destroyed = false;
      void load();
    },
    destroy: () => {
      active = false;
      destroyed = true;
      sequence += 1;
      controller?.abort();
      controller = null;
    },
    refresh: async () => {
      if (!active || destroyed) return;
      await load();
    },
    generate,
    downloadCertificate: () => {
      if (!active || destroyed || state.response?.status !== "ready") return;
      const response = state.response;
      let parsed: ParsedReservationCertificate;
      try {
        parsed = parseReservationCertificateText(response.certificate, response.expected, response.keyId);
      } catch (error) {
        emit({
          ...state,
          error: errorMessage(error, "O certificado em memória não corresponde a esta operação."),
        });
        return;
      }
      saveCurrent({
        filename: reservationCertificateFilename(operationId),
        content: parsed.certificate,
        mime: "application/json",
      });
    },
    downloadExpected: () => {
      if (!active || destroyed || state.response === null || state.response.status === "unavailable") return;
      const expected = state.response.expected;
      if (expected.operationId !== operationId) return;
      saveCurrent({
        filename: reservationExpectedFilename(operationId),
        content: serializeReservationExpected(expected),
        mime: "application/json",
      });
    },
  };
}
