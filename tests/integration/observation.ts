import { setTimeout as sleep } from "node:timers/promises";
import type { BridgeState } from "../../src/lib/domain/contracts.ts";

export type LedgerObservation =
  | { kind: "terminal"; status: "confirmed" | "failed"; state: BridgeState }
  | { kind: "inconclusive"; reason: "external_finality_observation_window_elapsed"; state: BridgeState };

interface ObservationOptions {
  initialState: BridgeState;
  operationId: string;
  advance: () => Promise<BridgeState>;
  /** Limits this observation, not chain finality or the operation's lifetime. */
  observationWindowMs: number;
  pollMs: number;
  clock?: { now: () => number; sleep: (ms: number) => Promise<void> };
}

/** A bounded observer never turns a pending operation into success, failure or a refund. */
export async function observeLedgerTransfer({
  initialState, operationId, advance, observationWindowMs, pollMs,
  clock = { now: Date.now, sleep },
}: ObservationOptions): Promise<LedgerObservation> {
  if (!Number.isFinite(observationWindowMs) || observationWindowMs < 0 || !Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error("Invalid bounded observation policy");
  }
  const deadline = clock.now() + observationWindowMs;
  let state = initialState;
  while (true) {
    const transaction = state.transactions.find((item) => item.id === operationId);
    if (!transaction) throw new Error("Observed operation missing from ledger state");
    if (transaction.status === "confirmed" || transaction.status === "failed") {
      return { kind: "terminal", status: transaction.status, state };
    }
    if (clock.now() >= deadline) {
      return { kind: "inconclusive", reason: "external_finality_observation_window_elapsed", state };
    }
    await clock.sleep(Math.min(pollMs, deadline - clock.now()));
    state = await advance();
  }
}
