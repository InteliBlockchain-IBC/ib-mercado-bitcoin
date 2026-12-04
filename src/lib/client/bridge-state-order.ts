import type { BridgeState } from "@/lib/domain/contracts";

/** Identidade pública do snapshot entregue pelo servidor; `revision` cresce a cada mudança. */
export interface BridgeSnapshotRef {
  accountId: string;
  revision: string;
}

export type SnapshotSource = "authoritative" | "stream" | "mutation";

export type SnapshotDecision =
  | "apply"
  | "apply-session-change"
  | "adopt-session"
  | "reject-stale"
  | "reject-identity"
  | "reject-invalid";

export type SnapshotApplyResult = "applied" | "stale" | "identity-mismatch" | "invalid" | "ignored";

/** Porta única para aplicar estado; SSE/polling nunca trocam a identidade. */
export type ApplyBridgeState = (next: BridgeState | null, source?: SnapshotSource) => SnapshotApplyResult;

export interface BridgeStateIdentity {
  sessionId: string | null;
  email: string | null;
  accountId: string | null;
  revision: string | null;
}

export function readStateIdentity(state: BridgeState | null): BridgeStateIdentity {
  return {
    sessionId: state?.sessionId ?? null,
    email: state?.user?.email ?? null,
    accountId: state?.snapshot?.accountId ?? null,
    revision: state?.snapshot?.revision ?? null,
  };
}

/** Contador SQLite é INTEGER assinado; revisão canônica é decimal sem zeros à esquerda. */
const MAX_REVISION = (1n << 63n) - 1n;

function parseRevision(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
  try {
    const parsed = BigInt(value);
    return parsed <= MAX_REVISION ? parsed : null;
  } catch {
    return null;
  }
}

/** Compara revisões canônicas como inteiros; `null` para formato/limite inválido. */
export function compareRevisions(current: string, incoming: string): number | null {
  const left = parseRevision(current);
  const right = parseRevision(incoming);
  if (left === null || right === null) return null;
  return left === right ? 0 : left < right ? -1 : 1;
}

function validIdentity(identity: BridgeStateIdentity): boolean {
  if (identity.email === null) {
    return identity.sessionId === null && identity.accountId === null && identity.revision === null;
  }
  if (typeof identity.email !== "string" || identity.email.length === 0) return false;
  if (typeof identity.sessionId !== "string" || identity.sessionId.length === 0) return false;
  if (typeof identity.accountId !== "string" || identity.accountId.length === 0) return false;
  return parseRevision(identity.revision) !== null;
}

/**
 * Decide como aplicar `incoming` sobre `current`:
 * - `authoritative` (GET `/api/state` e login/logout explícitos) pode trocar sessão/identidade;
 * - `stream` e `mutation` exigem a mesma sessão, mesmo usuário e mesmo `accountId`, e nunca
 *   aceitam revisão anterior; revisões só são comparadas dentro da mesma conta.
 */
export function decideSnapshotApplication(
  current: BridgeState | null,
  incoming: BridgeState | null,
  source: SnapshotSource,
): SnapshotDecision {
  if (!incoming) return "reject-invalid";
  const next = readStateIdentity(incoming);
  if (!validIdentity(next)) return "reject-invalid";
  if (current === null) return "apply";
  const previous = readStateIdentity(current);
  if (!validIdentity(previous)) return "reject-invalid";

  if (source === "authoritative") {
    if (next.sessionId !== previous.sessionId || next.email !== previous.email) {
      if (next.accountId !== null && previous.accountId !== null && next.accountId === previous.accountId) {
        const order = previous.revision !== null && next.revision !== null
          ? compareRevisions(previous.revision, next.revision)
          : null;
        // Sessão nova na MESMA conta: só troca os dados se a resposta for mais nova. Caso
        // contrário adota a identidade e preserva a revisão/dados já aplicados (SSE mais novo).
        return order !== null && order < 0 ? "apply-session-change" : "adopt-session";
      }
      return "apply-session-change";
    }
    if (next.accountId !== null && previous.accountId !== null && next.accountId !== previous.accountId) {
      return "reject-invalid";
    }
    if (next.revision !== null && previous.revision !== null) {
      const order = compareRevisions(previous.revision, next.revision);
      if (order === null) return "reject-invalid";
      return order > 0 ? "reject-stale" : "apply";
    }
    if (next.revision === null && previous.revision !== null) return "reject-stale";
    return "apply";
  }

  if (next.sessionId !== previous.sessionId || next.email !== previous.email) return "reject-identity";
  if (next.accountId === null || previous.accountId === null) return "reject-stale";
  if (next.accountId !== previous.accountId) return "reject-identity";
  if (next.revision === null || previous.revision === null) return "reject-stale";
  const order = compareRevisions(previous.revision, next.revision);
  if (order === null) return "reject-stale";
  return order > 0 ? "reject-stale" : "apply";
}
