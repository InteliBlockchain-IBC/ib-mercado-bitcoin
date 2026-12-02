import { createHash } from "node:crypto";
import type { Ledger } from "../domain/ledger.ts";
import { BridgeError } from "../domain/money.ts";
import { createPrivateSnapshot, parseExpectedSnapshot, publicSnapshot, type PrivateSnapshot } from "../domain/private-snapshot.ts";
import { parsePrivateProof, PRIVATE_PROOF_BYTES } from "../domain/private-proof.ts";
import { assertSameOrigin, errorResponse, readJsonValue, responseJson, sessionToken } from "./http.ts";
import { FixedWindowRateLimiter } from "./rate-limiter.ts";
import { runProofWorker, type SnapshotProofRunner, type SnapshotProofWork } from "./proof-worker.ts";
import manifest from "../../../experiments/private-ledger-snapshot/manifest.json" with { type: "json" };

const BASE = "/api/security/snapshot";
const SNAPSHOT_TTL_MS = 5 * 60_000;
const MAX_SNAPSHOTS = 32;
const REQUEST_LIMIT = 32 * 1024;
const SNAPSHOT_ID = /^[0-9a-f]{32}$/;
type Pending = { snapshot: PrivateSnapshot; accountId: string; expiresAt: number };

function bodyWithKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidBody();
  const body = value as Record<string, unknown>;
  if (Object.keys(body).length !== keys.length || !keys.every((key) => Object.hasOwn(body, key))) throw invalidBody();
  return body;
}
function invalidBody() { return new BridgeError("INVALID_PROOF_REQUEST", "Confira os dados da solicitação de prova."); }
function unavailable() { return new BridgeError("PROOF_UNAVAILABLE", "Não foi possível gerar ou verificar a prova. Confira o preparo ZK do servidor e tente novamente.", 503); }

/** Witness temporário em memória; nunca é incluído nas respostas ou em logs. */
export class SnapshotProofService {
  private pending: ReadonlyMap<string, Pending> = new Map();
  private busy = false;
  private readonly captureLimit = new FixedWindowRateLimiter(2, 60_000);
  private readonly proofLimit = new FixedWindowRateLimiter(2, 60_000);
  private readonly verifyLimit = new FixedWindowRateLimiter(12, 60_000);

  private readonly run: SnapshotProofRunner;
  private readonly now: () => number;

  constructor(run: SnapshotProofRunner = runProofWorker, now = Date.now) {
    this.run = run;
    this.now = now;
  }

  async handle(request: Request, ledger: Ledger): Promise<Response> {
    try {
      assertSameOrigin(request);
      const token = sessionToken(request);
      const accountId = ledger.accountForSession(token);
      if (!accountId || !token) throw new BridgeError("UNAUTHORIZED", "Entre na conta de demonstração para continuar.", 401);
      if (ledger.mode !== "simulated") throw new BridgeError("SNAPSHOT_SIMULATED_ONLY", "A prova desta versão está disponível somente no modo simulado.", 403);
      const path = new URL(request.url).pathname.replace(/\/$/, "");
      const value = await readJsonValue(request, REQUEST_LIMIT);
      this.assertSession(ledger, token, accountId);
      const key = createHash("sha256").update(token).digest("hex");
      this.pending = new Map([...this.pending].filter(([, entry]) => entry.expiresAt > this.now()));
      if (path === BASE) return this.capture(bodyWithKeys(value, []), ledger, accountId, key);
      if (path === `${BASE}/prove`) return await this.prove(bodyWithKeys(value, ["snapshotId"]), ledger, accountId, token, key, request.signal);
      if (path === `${BASE}/verify`) return await this.verify(bodyWithKeys(value, ["proof", "expected"]), ledger, accountId, token, request.signal);
      throw new BridgeError("NOT_FOUND", "Endpoint não encontrado.", 404);
    } catch (error) { return errorResponse(error); }
  }

  private capture(_body: Record<string, unknown>, ledger: Ledger, accountId: string, key: string): Response {
    if (!this.captureLimit.take(accountId, 1, this.now())) throw this.rateLimited();
    if (this.pending.size >= MAX_SNAPSHOTS && !this.pending.has(key)) throw this.rateLimited();
    // state() lê os seis compartimentos da mesma linha SQLite, sem await ou alteração do ledger.
    const snapshot = createPrivateSnapshot(ledger.state(accountId));
    const entry = { snapshot, accountId, expiresAt: this.now() + SNAPSHOT_TTL_MS };
    this.pending = new Map([...this.pending, [key, entry]]);
    return responseJson({ expected: publicSnapshot(snapshot), capturedAt: new Date(this.now()).toISOString() });
  }

  private async prove(body: Record<string, unknown>, ledger: Ledger, accountId: string, token: string, key: string, signal: AbortSignal): Promise<Response> {
    if (typeof body.snapshotId !== "string" || !SNAPSHOT_ID.test(body.snapshotId)) throw invalidBody();
    const entry = this.pending.get(key);
    if (!entry || entry.accountId !== accountId || entry.snapshot.snapshotId !== body.snapshotId) {
      throw new BridgeError("SNAPSHOT_EXPIRED", "O retrato expirou ou não pertence a esta sessão. Gere uma nova prova.", 404);
    }
    if (this.busy || !this.proofLimit.take(accountId, 1, this.now())) throw this.rateLimited();
    this.pending = new Map([...this.pending].filter(([session]) => session !== key));
    const result = await this.work({ operation: "prove", snapshot: entry.snapshot }, signal);
    this.assertSession(ledger, token, accountId);
    if (!result || typeof result !== "object") throw unavailable();
    const output = result as Record<string, unknown>;
    try { parsePrivateProof(output.proof, publicSnapshot(entry.snapshot), manifest); }
    catch { throw unavailable(); }
    if (!Number.isSafeInteger(output.proveMs) || Number(output.proveMs) < 0 || output.proofBytes !== PRIVATE_PROOF_BYTES) throw unavailable();
    return responseJson({ proof: output.proof, proveMs: output.proveMs, proofBytes: PRIVATE_PROOF_BYTES });
  }

  private async verify(body: Record<string, unknown>, ledger: Ledger, accountId: string, token: string, signal: AbortSignal): Promise<Response> {
    const expected = parseExpectedSnapshot(body.expected);
    if (this.busy || !this.verifyLimit.take(accountId, 1, this.now())) throw this.rateLimited();
    const result = await this.work({ operation: "verify", proof: body.proof, expected }, signal);
    this.assertSession(ledger, token, accountId);
    if (!result || typeof result !== "object" || !("valid" in result) || typeof result.valid !== "boolean") throw unavailable();
    return responseJson({ valid: result.valid, checkedAt: new Date(this.now()).toISOString() });
  }

  private async work(input: SnapshotProofWork, signal: AbortSignal): Promise<unknown> {
    this.busy = true;
    try { return await this.run(input, signal); }
    catch (error) { if (error instanceof BridgeError && error.status === 429) throw error; console.error("Processo ZK indisponível"); throw unavailable(); }
    finally { this.busy = false; }
  }

  private assertSession(ledger: Ledger, token: string, accountId: string): void {
    if (ledger.accountForSession(token) !== accountId) throw new BridgeError("UNAUTHORIZED", "A sessão terminou. Entre novamente para continuar.", 401);
  }

  private rateLimited() { return new BridgeError("PROOF_BUSY", "O verificador está ocupado ou o limite foi atingido. Aguarde um minuto e tente novamente.", 429); }
}

const shared = globalThis as typeof globalThis & { mbSnapshotProofService?: SnapshotProofService };
export function snapshotProofService(): SnapshotProofService {
  shared.mbSnapshotProofService ??= new SnapshotProofService();
  return shared.mbSnapshotProofService;
}
