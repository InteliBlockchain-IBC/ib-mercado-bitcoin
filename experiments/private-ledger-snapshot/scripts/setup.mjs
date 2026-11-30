import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, CIRCUIT_FILE, KEY_FILE, readCircuit, sha256, validateVerificationKey } from "../lib/artifacts.ts";
import manifest from "../manifest.json" with { type: "json" };

async function setup() {
  const compiler = resolve(process.env.NARGO_BIN ?? join(ROOT, ".tools/nargo"));
  let compilerDigest;
  try { compilerDigest = sha256(readFileSync(compiler)); } catch { throw new Error("NARGO_REQUIRED: instale o compilador fixado conforme o README do experimento."); }
  if (compilerDigest !== manifest.compilerBinarySha256LinuxX64) throw new Error("UNTRUSTED_COMPILER: o binário não corresponde ao release Linux x64 fixado.");
  const circuitDirectory = join(ROOT, "circuit");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? "/tmp" };
  for (const args of [["test"], ["compile"]]) {
    const result = spawnSync(compiler, args, { cwd: circuitDirectory, env, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0) throw new Error("CIRCUIT_BUILD_FAILED: testes ou compilação recusados pelo Noir; nenhuma checagem foi desativada.");
    process.stdout.write(result.stdout);
  }
  const source = join(circuitDirectory, "target/private_snapshot.json");
  const circuit = readCircuit(source);
  const api = await Barretenberg.new({ threads: 1 });
  try {
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    const key = validateVerificationKey(await backend.getVerificationKey({ verifierTarget: "evm" }));
    mkdirSync(join(ROOT, ".artifacts"), { recursive: true, mode: 0o700 });
    writeFileSync(CIRCUIT_FILE, JSON.stringify(circuit), { mode: 0o600 });
    writeFileSync(KEY_FILE, key, { mode: 0o600 });
    console.log("Circuito e chave verificadora conferidos. Modo zero-knowledge habilitado.");
  } finally {
    await api.destroy();
  }
}

try { await setup(); } catch (error) {
  const code = error instanceof Error ? error.message.split(":")[0] : "SETUP_FAILED";
  console.error(`${code}: preparação interrompida; confira o compilador e as dependências fixadas no README.`);
  process.exitCode = 2;
}
