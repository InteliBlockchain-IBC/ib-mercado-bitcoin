import { createHash, timingSafeEqual } from "node:crypto";
import type { BridgeState } from "../domain/contracts.ts";
import { BridgeError } from "../domain/money.ts";

/** A non-authenticating reference, domain-separated from the stored session-token hash. */
export function sessionReference(token: string | null): string | null {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return createHash("sha256").update("mbwb.session.reference.v1\0").update(token).digest("hex");
}

/** Bind a public snapshot to the cookie which authorized this response, never to the token itself. */
export function sessionState(state: BridgeState, token: string | null): BridgeState {
  return { ...state, sessionId: state.user ? sessionReference(token) : null };
}

export function assertSessionReference(token: string | null, expected: unknown): void {
  const actual = sessionReference(token);
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) || !actual
    || !timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"))) {
    throw new BridgeError("SESSION_CHANGED", "A sessão mudou. Atualize a página e conecte a wallet novamente.", 409);
  }
}
