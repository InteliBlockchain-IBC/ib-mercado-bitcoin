import { readSepoliaConfig } from "../../src/lib/chain/clients.ts";
import { isMainScript, loadEnvFiles } from "./script-env.mjs";

/** Offline only: use the runtime validator, including normalized RPC origins. */
export function runPreflight(env = process.env) {
  const mode = env.WALLET_PROVIDER ?? "simulated";
  if (mode === "simulated") {
    console.log("Preflight: modo simulated ativo; nenhuma configuração externa é necessária.");
    return true;
  }
  const errors = [];
  if (mode !== "privy") {
    errors.push("WALLET_PROVIDER deve ser 'simulated' ou 'privy'.");
  } else {
    for (const name of ["PRIVY_APP_ID", "PRIVY_APP_SECRET"]) {
      if (!env[name]?.trim()) errors.push(`${name} está ausente ou vazio.`);
    }
    try { readSepoliaConfig(env); }
    catch (error) { errors.push(error.message); }
  }
  if (errors.length) {
    console.error("Preflight da PoC Sepolia falhou:");
    for (const message of errors) console.error(`- ${message}`);
    console.error("Nenhum valor de variável de ambiente foi exibido.");
    return false;
  }
  console.log("Preflight: configuração local válida, incluindo dois RPCs HTTPS de origens normalizadas distintas e chave correspondente à tesouraria.");
  console.log('Sem rede: não autenticou serviços nem confirmou Sepolia, suporte safe, contrato, saldos ou permissões. Execute npm run poc:profile -- --profile "$PROFILE" -- diagnose com o MESMO caminho absoluto do perfil retido antes de prosseguir; não recapture de .env.');
  return true;
}

if (isMainScript(import.meta.url)) {
  try {
    loadEnvFiles();
    if (!runPreflight()) process.exitCode = 1;
  } catch {
    console.error("Falha ao carregar configuração de ambiente; nenhum valor foi exibido.");
    process.exitCode = 1;
  }
}
