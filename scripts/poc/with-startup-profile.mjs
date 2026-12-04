import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readStartupProfile, startupEnvironment, assertStartupLedger } from "./startup-profile.mjs";
import { isMainScript } from "./script-env.mjs";

const require = createRequire(import.meta.url);
const scripts = { preflight: fileURLToPath(new URL("./preflight-poc.mjs", import.meta.url)), diagnose: fileURLToPath(new URL("./sepolia-diagnostics.mjs", import.meta.url)) };
const usage = () => new Error("Uso: poc:profile --profile CAMINHO_ABSOLUTO -- dev|build|start|preflight|diagnose");
export function startupCommand(argv, baseEnv = process.env) {
  if (argv.length !== 4 || argv[0] !== "--profile" || argv[2] !== "--" || !["dev", "build", "start", "preflight", "diagnose"].includes(argv[3])) throw usage();
  const profile = readStartupProfile(argv[1]);
  const command = argv[3];
  if ((command === "dev" && profile.mode !== "development") || (["build", "start"].includes(command) && profile.mode !== "production")) throw usage();
  const args = scripts[command] ? [scripts[command]] : [require.resolve("next/dist/bin/next"), command, ...(["dev", "start"].includes(command) ? ["--hostname", "127.0.0.1"] : [])];
  return { profile, args, env: startupEnvironment(profile, baseEnv) };
}

if (isMainScript(import.meta.url)) {
  try {
    const { profile, args, env } = startupCommand(process.argv.slice(2));
    const db = new DatabaseSync(profile.databasePath, { readOnly: true });
    try { assertStartupLedger(db, profile); } finally { db.close(); }
    const child = spawn(process.execPath, args, { env, stdio: "inherit", shell: false });
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
    child.on("error", () => { console.error("Falha ao iniciar comando do perfil; nenhum valor foi exibido."); process.exitCode = 2; });
    child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 2); });
  } catch {
    console.error("Perfil/comando de startup inválido ou indisponível; nenhum valor foi exibido.");
    process.exitCode = 2;
  }
}
