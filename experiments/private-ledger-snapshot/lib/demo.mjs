import { syntheticLedger } from "../../../tests/helpers/synthetic-ledger.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../../../src/lib/domain/ledger.ts";
import { captureLedgerSnapshot } from "../../../src/lib/domain/private-snapshot-reader.ts";
import { publicSnapshot, expectedPublicInputs } from "../../../src/lib/domain/private-snapshot.ts";
import { writeJsonExclusive } from "./files.ts";
import { proveSnapshot } from "./proof.mjs";
import { childEnvironment } from "../../../src/lib/server/child-environment.ts";

const CLI = fileURLToPath(new URL("../scripts/cli.mjs", import.meta.url));

async function syntheticSnapshot(directory) {
  const database = join(directory, "synthetic.sqlite");
  const ledger = syntheticLedger(database);
  try {
    ledger.requestCode("zk-demo@example.com", 1_000);
    const { token } = ledger.login("zk-demo@example.com", "123456", 1_000);
    const accountId = ledger.accountForSession(token, 1_000);
    assert.ok(accountId);
    await ledger.activateWallet(accountId);
    await ledger.transfer(accountId, { direction: "mb_to_wallet", amount: "1000" }, "zk-demonstration", 1_000);
    const before = ledger.state(accountId);
    const snapshot = captureLedgerSnapshot(database, accountId);
    assert.deepEqual(ledger.state(accountId), before);
    return snapshot;
  } finally {
    ledger.close();
  }
}

function independentCheck(directory, label, proof, expected, shouldAccept) {
  const proofPath = join(directory, `${label}.proof.json`);
  const expectedPath = join(directory, `${label}.expected.json`);
  writeJsonExclusive(proofPath, proof);
  writeJsonExclusive(expectedPath, expected);
  const result = spawnSync(process.execPath, [CLI, "verify", "--proof", proofPath, "--expected", expectedPath], {
    env: childEnvironment(), windowsHide: true,
    encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024,
  });
  // Falha operacional (2), crash ou timeout nunca contam como rejeição criptográfica.
  assert.equal(result.status, shouldAccept ? 0 : 1, `Verificação independente indisponível ou resultado incorreto: ${label}`);
  return { case: label, accepted: result.status === 0, independentProcess: true };
}

export async function runDemo() {
  const directory = mkdtempSync(join(tmpdir(), "mb-zk-demo-"));
  const snapshot = await syntheticSnapshot(directory);
  const expected = publicSnapshot(snapshot);
  writeJsonExclusive(join(directory, "snapshot.private.json"), snapshot);
  writeJsonExclusive(join(directory, "expected.json"), expected);
  const started = performance.now();
  const proof = await proveSnapshot(snapshot);
  const proveMs = Math.round(performance.now() - started);
  const valid = independentCheck(directory, "valid", proof, expected, true);
  const altered = (change) => {
    const reference = { ...expected, ...change };
    return [ { ...proof, publicInputs: expectedPublicInputs(reference) }, reference ];
  };
  const [changedSnapshot, snapshotReference] = altered({ snapshotId: "ff".repeat(16) });
  const [changedCommitment, commitmentReference] = altered({ commitment: "ff".repeat(32) });
  const damaged = Buffer.from(proof.proof, "base64");
  damaged[0] ^= 1;
  const cases = [
    valid,
    independentCheck(directory, "changed-snapshot", changedSnapshot, snapshotReference, false),
    independentCheck(directory, "changed-commitment", changedCommitment, commitmentReference, false),
    independentCheck(directory, "changed-total", proof, { ...expected, totalMicros: "9999999999" }, false),
    independentCheck(directory, "damaged-proof", { ...proof, proof: damaged.toString("base64") }, expected, false),
  ];
  console.log(JSON.stringify({
    source: "Ledger SQLite simulado; leitura consistente sem alteração dos saldos",
    property: "Abertura privada do compromisso, limites e conservação dos quatro saldos e dois restos",
    total: "10000 MockUSDC", proveMs, proofBytes: Buffer.from(proof.proof, "base64").length,
    nodeMaxRssKiB: process.resourceUsage().maxRSS, cases, artifacts: directory,
    limits: "Não prova autenticidade do ledger, histórico, completude ou solvência on-chain.",
    share: "Compartilhe proof e expected; nunca snapshot.private.json.",
  }, null, 2));
}
