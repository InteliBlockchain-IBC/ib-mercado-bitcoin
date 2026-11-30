import { writeFileSync } from "node:fs";
import { BridgeError } from "../../../src/lib/domain/money.ts";
import { PRIVATE_PROOF_BYTES } from "../../../src/lib/domain/private-proof.ts";

const reply = (value) => writeFileSync(3, JSON.stringify(value));
async function main() {
  let bytes = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    if (bytes.length + chunk.length > 64 * 1024) throw new Error("INPUT_LIMIT");
    bytes = Buffer.concat([bytes, chunk]);
  }
  const input = JSON.parse(bytes.toString("utf8"));
  const { proveSnapshot, verifySnapshotProof } = await import("../lib/proof.mjs");
  if (input.operation === "prove") {
    const started = performance.now();
    const proof = await proveSnapshot(input.snapshot);
    reply({ proof, proveMs: Math.round(performance.now() - started), proofBytes: PRIVATE_PROOF_BYTES });
    return;
  }
  if (input.operation !== "verify") throw new Error("INVALID_OPERATION");
  try {
    const valid = await verifySnapshotProof(input.proof, input.expected);
    reply({ valid });
  } catch (error) {
    if (!(error instanceof BridgeError) || !["INVALID_PRIVATE_PROOF", "INVALID_PRIVATE_SNAPSHOT"].includes(error.code)) throw error;
    reply({ valid: false });
  }
}

try { await main(); }
catch { process.stderr.write("PROOF_UNAVAILABLE\n"); process.exitCode = 2; }
