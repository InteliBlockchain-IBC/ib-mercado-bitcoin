import { join } from "node:path";
import { BridgeError } from "../../../src/lib/domain/money.ts";
import { parsePrivateSnapshot, publicSnapshot } from "../../../src/lib/domain/private-snapshot.ts";
import { readJson, writeJsonExclusive, createPrivateDirectory } from "../lib/files.ts";

const COMMANDS = {
  demo: [],
  export: ["--database", "--account-id", "--out"],
  prove: ["--snapshot", "--out"],
  verify: ["--proof", "--expected"],
};

function argumentsFor(args) {
  const [command, ...rest] = args;
  if (!Object.hasOwn(COMMANDS, command)) throw new Error("INVALID_COMMAND");
  const flags = COMMANDS[command];
  const entries = Array.from({ length: rest.length / 2 }, (_, index) => [rest[index * 2], rest[index * 2 + 1]]);
  if (rest.length !== flags.length * 2 || new Set(entries.map(([key]) => key)).size !== flags.length
    || !entries.every(([key, value]) => flags.includes(key) && typeof value === "string" && value.length > 0 && !value.startsWith("--"))) {
    throw new Error("INVALID_COMMAND");
  }
  return { command, options: Object.fromEntries(entries) };
}

async function main() {
  const { command, options } = argumentsFor(process.argv.slice(2));
  if (command === "demo") {
    const { runDemo } = await import("../lib/demo.mjs");
    await runDemo();
    return;
  }
  if (command === "export") {
    const { captureLedgerSnapshot } = await import("../../../src/lib/domain/private-snapshot-reader.ts");
    const snapshot = captureLedgerSnapshot(options["--database"], options["--account-id"]);
    createPrivateDirectory(options["--out"]);
    writeJsonExclusive(join(options["--out"], "snapshot.private.json"), snapshot);
    writeJsonExclusive(join(options["--out"], "expected.json"), publicSnapshot(snapshot));
    console.log("SNAPSHOT_EXPORTED: guarde expected.json antes da prova; não compartilhe snapshot.private.json.");
    return;
  }
  if (command === "prove") {
    const snapshot = parsePrivateSnapshot(readJson(options["--snapshot"], 8_192));
    const { proveSnapshot } = await import("../lib/proof.mjs");
    const proof = await proveSnapshot(snapshot);
    writeJsonExclusive(options["--out"], proof);
    console.log("PROOF_CREATED: compartilhe apenas proof.json e a referência pública previamente retida.");
    return;
  }
  const expected = readJson(options["--expected"], 2_048);
  const proof = readJson(options["--proof"], 32_768);
  const { verifySnapshotProof } = await import("../lib/proof.mjs");
  const valid = await verifySnapshotProof(proof, expected);
  console.log(valid ? "PROOF_VALID: compromisso e regras contábeis conferidos." : "PROOF_INVALID: a prova não verifica para a referência esperada.");
  process.exitCode = valid ? 0 : 1;
}

const requestedCommand = process.argv[2];

try { await main(); } catch (error) {
  const invalid = requestedCommand === "verify" && error instanceof BridgeError
    && ["INVALID_PRIVATE_PROOF", "INVALID_PRIVATE_SNAPSHOT"].includes(error.code);
  const commandError = error instanceof Error && error.message === "INVALID_COMMAND";
  console.error(commandError
    ? "INVALID_COMMAND: use demo; export --database BANCO --account-id ID --out NOVO_DIRETORIO; prove --snapshot PRIVADO --out PROVA; verify --proof PROVA --expected REFERENCIA."
    : invalid ? "PROOF_INVALID: formato, compromisso ou referência incompatíveis."
      : "PROOF_UNAVAILABLE: não foi possível concluir. Confira entradas, destinos novos e a preparação local.");
  process.exitCode = invalid ? 1 : 2;
}
