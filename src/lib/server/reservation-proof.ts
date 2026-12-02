import type { Ledger } from "../domain/ledger.ts";
import type { EvidenceSnapshot } from "../domain/reservation-store.ts";
import type { ProofTrust, ReservationCertificate, ReservationExpected } from "../domain/reservation-types.ts";
import { parseReservationCertificate, parseReservationCertificateBytes, reservationExpected, sameReservationAttestation, serializeReservationCertificate } from "../domain/reservation-certificate.ts";
import { BridgeError } from "../domain/money.ts";
import { assertSameOrigin, errorResponse, readJsonValue, responseJson, sessionToken } from "./http.ts";
import { FixedWindowRateLimiter } from "./rate-limiter.ts";
import { runProofWorker, type ReservationProofRunner, type ReservationProofWork } from "./proof-worker.ts";
import manifest from "../../../experiments/private-reservation/manifest.json" with { type: "json" };

const PATH = /^\/api\/security\/reservations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/prove)?\/?$/;
const unavailable = () => new BridgeError("RESERVATION_PROOF_UNAVAILABLE", "Não foi possível processar o comprovante. Confira as chaves e o preparo ZK do servidor.", 503);
const changed = () => new BridgeError("RESERVATION_PROOF_INVALID", "O comprovante não corresponde à captura da reserva.", 409);
function emptyBody(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length) {
    throw new BridgeError("INVALID_PROOF_REQUEST", "Envie um objeto JSON vazio para gerar o comprovante.");
  }
}
function reference(evidence: EvidenceSnapshot) {
  return { expected: reservationExpected(evidence.capture.context), keyId: evidence.capture.keyId };
}

/** A prova é um comprovante histórico; este serviço nunca envia ou liquida transferências. */
export class ReservationProofService {
  private readonly generationLimit = new FixedWindowRateLimiter(2, 60_000);
  private readonly readLimit = new FixedWindowRateLimiter(12, 60_000);
  private readonly run: ReservationProofRunner;
  private readonly trust: ProofTrust;
  private readonly now: () => number;
  constructor(run: ReservationProofRunner = runProofWorker, trust: ProofTrust = manifest, now = Date.now) {
    this.run = run; this.trust = trust; this.now = now;
  }
  async handle(request: Request, ledger: Ledger): Promise<Response> {
    try {
      assertSameOrigin(request);
      const match = PATH.exec(new URL(request.url).pathname);
      if (!match) throw new BridgeError("NOT_FOUND", "Endpoint não encontrado.", 404);
      const generating = request.method === "POST" && Boolean(match[2]);
      if (!generating && !(request.method === "GET" && !match[2])) throw new BridgeError("METHOD_NOT_ALLOWED", "Método não permitido.", 405);
      const token = sessionToken(request);
      const accountId = ledger.accountForSession(token, this.now());
      if (!token || !accountId) throw new BridgeError("UNAUTHORIZED", "Entre na conta de demonstração para continuar.", 401);
      const assertSession = () => {
        if (ledger.accountForSession(token, this.now()) !== accountId) throw new BridgeError("UNAUTHORIZED", "A sessão terminou. Entre novamente para continuar.", 401);
        if (request.signal.aborted) throw unavailable();
      };
      if (generating) { emptyBody(await readJsonValue(request, 32_768)); assertSession(); }
      const limit = generating ? this.generationLimit : this.readLimit;
      if (!limit.take(accountId, 1, this.now())) throw new BridgeError("PROOF_BUSY", "O limite de comprovantes foi atingido. Aguarde um minuto.", 429);
      const id = match[1];
      const evidence = ledger.reservations.read(accountId, id);
      if (!evidence) {
        if (generating) throw changed();
        return responseJson({ status: "unavailable" });
      }
      const expected = reservationExpected(evidence.capture.context);
      if (!generating && evidence.certificate === null) return responseJson({ status: "captured", ...reference(evidence) });
      const certificate = evidence.certificate !== null
        ? this.cachedCertificate(evidence.certificate, expected)
        : await this.generate(evidence, request.signal);
      if (!sameReservationAttestation(certificate, evidence.capture)) throw changed();
      assertSession();
      const publicKey = ledger.reservations.verificationKey.export({ format: "pem", type: "spki" }).toString();
      const verified = await this.work({ operation: "reservation_verify", certificate, expected, publicKey }, request.signal);
      if (!verified || typeof verified !== "object" || !("valid" in verified) || verified.valid !== true) throw changed();
      const bytes = serializeReservationCertificate(certificate);
      const payload = { status: "ready", ...reference(evidence), certificate: bytes };
      if (Buffer.byteLength(JSON.stringify(payload)) > 65_536) throw unavailable();
      if (generating) ledger.reservations.commitVerified(accountId, id, evidence, bytes, assertSession);
      else ledger.reservations.checkVerified(accountId, id, evidence, assertSession);
      return responseJson(payload);
    } catch (error) { return errorResponse(error); }
  }
  private cachedCertificate(bytes: string, expected: ReservationExpected): ReservationCertificate {
    try { return parseReservationCertificateBytes(Buffer.from(bytes), expected, this.trust); }
    catch { throw changed(); }
  }
  private async generate(evidence: EvidenceSnapshot, signal: AbortSignal): Promise<ReservationCertificate> {
    const result = await this.work({ operation: "reservation_prove", capture: evidence.capture }, signal);
    try {
      if (!result || typeof result !== "object" || !("certificate" in result) || !("proveMs" in result)
        || typeof result.proveMs !== "number" || !Number.isFinite(result.proveMs) || result.proveMs < 0) throw unavailable();
      return parseReservationCertificate(result.certificate, reservationExpected(evidence.capture.context), this.trust);
    } catch { throw unavailable(); }
  }
  private async work(input: ReservationProofWork, signal: AbortSignal): Promise<unknown> {
    try { return await this.run(input, signal); }
    catch (error) {
      if (error instanceof BridgeError && error.status === 429) throw error;
      console.error("Processo do comprovante de reserva indisponível");
      throw unavailable();
    }
  }
}
const shared = globalThis as typeof globalThis & { mbReservationProofService?: ReservationProofService };
export function reservationProofService(): ReservationProofService {
  shared.mbReservationProofService ??= new ReservationProofService();
  return shared.mbReservationProofService;
}
