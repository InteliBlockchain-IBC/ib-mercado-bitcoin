import { it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { spawn } from "node:child_process";
import { runProofWorker } from "../../src/lib/server/proof-worker.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

function controlledChild() {
  const result = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdio: [null, null, null, result], kill: vi.fn(),
  });
  return { child, result };
}

it("admits at most one child across protocols and releases only after close, including errors", async () => {
  const signal = new AbortController().signal;
  const first = controlledChild(), second = controlledChild();
  vi.mocked(spawn).mockReturnValueOnce(first.child as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(second.child as unknown as ReturnType<typeof spawn>);
  const snapshot = { operation: "verify" as const, proof: null, expected: { schema: "mbwb.private.snapshot.v1" as const, snapshotId: "01".repeat(16), environment: "00".repeat(32), totalMicros: "10000000000", commitment: "00".repeat(32) } };
  const reservation = { operation: "reservation_verify" as const, certificate: null as never, expected: null as never, publicKey: "invalid" };
  let completed = false;
  const pending = runProofWorker(snapshot, signal).then(
    value => { completed = true; return value; },
    error => { completed = true; return error; },
  );
  try {
    await expect(runProofWorker(reservation, signal)).rejects.toMatchObject({ status: 429 });
    first.child.emit("error", new Error("controlled worker failure"));
    first.child.emit("exit", 1);
    await nextTurn();
    expect(completed).toBe(false);
    await expect(runProofWorker(reservation, signal)).rejects.toMatchObject({ status: 429 });
    first.child.emit("close", 1);
    expect(await pending).toMatchObject({ status: 503 });
    const next = runProofWorker(reservation, signal);
    second.result.write(Buffer.from('{"valid":false}\n'));
    second.child.emit("close", 0);
    await expect(next).resolves.toEqual({ valid: false });
  } finally {
    first.child.emit("close", 1);
    second.child.emit("close", 1);
  }
});
