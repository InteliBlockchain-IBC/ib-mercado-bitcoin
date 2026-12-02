import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { BridgeError } from "../domain/money.ts";
import type { ExpectedSnapshot, PrivateSnapshot } from "../domain/private-snapshot.ts";
import type { ReservationCapture, ReservationCertificate, ReservationExpected } from "../domain/reservation-types.ts";
import { childEnvironment } from "./child-environment.ts";

export type SnapshotProofWork =
  | { operation: "prove"; snapshot: PrivateSnapshot }
  | { operation: "verify"; proof: unknown; expected: ExpectedSnapshot };
export type ReservationProofWork =
  | { operation: "reservation_prove"; capture: ReservationCapture }
  | { operation: "reservation_verify"; certificate: ReservationCertificate; expected: ReservationExpected; publicKey: string };
export type ProofWork = SnapshotProofWork | ReservationProofWork;
export type ProofRunner = (input: ProofWork, signal: AbortSignal) => Promise<unknown>;
export type SnapshotProofRunner = (input: SnapshotProofWork, signal: AbortSignal) => Promise<unknown>;
export type ReservationProofRunner = (input: ReservationProofWork, signal: AbortSignal) => Promise<unknown>;
const WORKER_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 64 * 1024;

const admission = globalThis as typeof globalThis & { mbProofWorkerActive?: boolean };

export const runProofWorker: ProofRunner = async (input, signal) => {
  if (signal.aborted) throw unavailable();
  if (admission.mbProofWorkerActive) throw new BridgeError("PROOF_BUSY", "O verificador está ocupado. Aguarde a conclusão da prova.", 429);
  admission.mbProofWorkerActive = true;
  try {
    const encoded = JSON.stringify(input);
    if (Buffer.byteLength(encoded) > OUTPUT_LIMIT) throw unavailable();
    return await execute(input, encoded, signal);
  } finally { admission.mbProofWorkerActive = false; }
};

function execute(input: ProofWork, encoded: string, signal: AbortSignal): Promise<unknown> {
  const { promise, resolve: accept, reject } = Promise.withResolvers<unknown>();
  const grouped = process.platform !== "win32";
  const script = input.operation.startsWith("reservation_")
    ? "experiments/private-reservation/scripts/web-worker.mjs"
    : "experiments/private-ledger-snapshot/scripts/web-worker.mjs";
  const child = spawn(process.execPath, [resolve(script)], {
    cwd: process.cwd(), detached: grouped, stdio: ["pipe", "ignore", "ignore", "pipe"],
    env: { ...childEnvironment(), NODE_ENV: "production",
      ...(input.operation.startsWith("reservation_") && process.env.MB_RESERVATION_CRS_PATH
        ? { MB_RESERVATION_CRS_PATH: process.env.MB_RESERVATION_CRS_PATH } : {}) }, windowsHide: true,
  });
  let output = Buffer.alloc(0);
  let failed = false;
  const kill = () => {
    failed = true;
    try {
      if (grouped && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch { /* O processo pode ter encerrado entre o evento e o sinal. */ }
  };
  const timer = setTimeout(kill, WORKER_TIMEOUT_MS);
  signal.addEventListener("abort", kill, { once: true });
  if (signal.aborted) kill();
  child.stdio[3]?.on("data", (chunk: Buffer) => {
    if (output.length + chunk.length > OUTPUT_LIMIT) { kill(); return; }
    output = Buffer.concat([output, chunk]);
  });
  // stdout/stderr das bibliotecas são descartados; apenas fd 3 transporta o resultado público.
  child.stdin?.on("error", kill);
  child.on("error", () => { failed = true; });
  child.on("close", (code) => {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
    if (failed || code !== 0) { reject(unavailable()); return; }
    try { accept(JSON.parse(output.toString("utf8"))); }
    catch { reject(unavailable()); }
  });
  child.stdin?.end(encoded);
  return promise;
}

function unavailable(): BridgeError {
  return new BridgeError("PROOF_UNAVAILABLE", "A prova não pôde ser processada. Confira o preparo ZK do servidor e tente novamente.", 503);
}
