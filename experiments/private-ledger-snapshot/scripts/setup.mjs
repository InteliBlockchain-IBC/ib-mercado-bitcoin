import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, CIRCUIT_FILE, KEY_FILE, readCircuit, readPinnedCircuit, sha256, validateVerificationKey } from "../lib/artifacts.ts";
import { childEnvironment } from "../../../src/lib/server/child-environment.ts";
import manifest from "../manifest.json" with { type: "json" };

function rebuild(pinned) {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("NARGO_PLATFORM_UNSUPPORTED: a reconstrução fixada exige Linux x64; o preparo portátil não precisa de Nargo.");
  }
  const compiler = resolve(process.env.NARGO_BIN ?? join(ROOT, ".tools/nargo"));
  let digest;
  try { digest = sha256(readFileSync(compiler)); }
  catch { throw new Error("NARGO_REQUIRED: instale o compilador fixado conforme o README."); }
  if (digest !== manifest.compilerBinarySha256LinuxX64) throw new Error("UNTRUSTED_COMPILER: o binário diverge do release fixado.");
  const directory = join(ROOT, "circuit");
  for (const args of [["test"], ["compile"]]) {
    const result = spawnSync(compiler, args, { cwd: directory, env: childEnvironment(), windowsHide: true, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0) throw new Error("CIRCUIT_BUILD_FAILED: testes ou compilação recusados pelo Noir; nenhuma checagem foi desativada.");
    process.stdout.write(result.stdout);
  }
  const compiled = readCircuit(join(directory, "target/private_snapshot.json"));
  if (JSON.stringify(compiled) !== JSON.stringify(pinned)) throw new Error("UNTRUSTED_PROOF_ARTIFACT: a reconstrução diverge do artefato portátil.");
  return compiled;
}

async function setup() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--rebuild")) throw new Error("INVALID_SETUP_COMMAND");
  const pinned = readPinnedCircuit();
  const circuit = args[0] === "--rebuild" ? rebuild(pinned) : pinned;
  const api = await Barretenberg.new({ threads: 1 });
  try {
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    const key = validateVerificationKey(await backend.getVerificationKey({ verifierTarget: "evm" }));
    mkdirSync(join(ROOT, ".artifacts"), { recursive: true, mode: 0o700 });
    writeFileSync(CIRCUIT_FILE, JSON.stringify(circuit), { mode: 0o600 });
    writeFileSync(KEY_FILE, key, { mode: 0o600 });
    console.log("Fontes, artefato portátil e chave verificadora conferidos. Modo zero-knowledge habilitado.");
  } finally {
    await api.destroy();
  }
}

try { await setup(); } catch (error) {
  const code = error instanceof Error ? error.message.split(":")[0] : "SETUP_FAILED";
  console.error(`${code}: preparação interrompida; confira fontes, artefatos e dependências fixadas no README.`);
  process.exitCode = 2;
}
