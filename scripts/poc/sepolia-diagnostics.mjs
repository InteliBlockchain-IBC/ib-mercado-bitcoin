// Somente leitura. Nunca imprime endpoints, chaves ou erros brutos do provedor.
import { formatEther, formatUnits, http } from "viem";
import { createConfirmationClient, readSepoliaConfig, pimlicoBundlerUrl } from "../../src/lib/chain/clients.ts";
import { isMainScript, loadEnvFiles } from "./script-env.mjs";

const SEPOLIA_CHAIN_ID = 11155111;
const EXPECTED_DECIMALS = 6;
const ENTRY_POINT_V06 = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
const erc20Abi = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
];
const HASH = /^0x[0-9a-f]{64}$/i;

function validBlock(block, number) {
  return block && typeof block.number === "bigint" && block.number >= 0n
    && (number === undefined || block.number === number) && HASH.test(block.hash ?? "")
    && !/^0x0{64}$/i.test(block.hash);
}

/** Dependencies are injectable; importing this module never loads env or calls a service. */
export async function runDiagnostics({
  env = process.env,
  createClient = (url) => createConfirmationClient(url, http(url, { retryCount: 1, timeout: 15_000 })),
  fetchRpc = fetch,
} = {}) {
  let failures = 0;
  const pass = (message) => console.log(`PASS  ${message}`);
  const fail = (message) => { failures += 1; console.log(`FAIL  ${message}`); };
  let cfg;
  try { cfg = readSepoliaConfig(env); }
  catch (error) {
    fail(error.message); // Runtime configuration errors contain variable names only.
    console.log("\nDiagnóstico Sepolia falhou; configuração inválida, nenhuma consulta enviada.");
    return false;
  }
  pass("configuração local: dois RPCs HTTPS distintos, token e chave correspondente à tesouraria");
  const clients = [createClient(cfg.rpcUrl), createClient(cfg.confirmationRpcUrl)];
  const heads = [];
  for (const [index, client] of clients.entries()) {
    const label = index === 0 ? "RPC A" : "RPC de confirmação";
    try {
      if (await client.getChainId() !== SEPOLIA_CHAIN_ID) {
        fail(`${label}: chainId diferente de Sepolia (11155111)`);
        heads.push(null);
        continue;
      }
      pass(`${label}: chainId Sepolia (11155111)`);
      const head = await client.getBlock({ blockTag: "safe" });
      if (!validBlock(head)) throw new Error("safe inválido");
      const canonical = await client.getBlock({ blockNumber: head.number });
      if (!validBlock(canonical, head.number) || canonical.hash.toLowerCase() !== head.hash.toLowerCase()) {
        throw new Error("safe não canônico");
      }
      heads.push(canonical);
      pass(`${label}: safe disponível e cabeça canônica consultável por número`);
    } catch {
      heads.push(null);
      fail(`${label}: consulta indisponível ou suporte safe/cabeça canônica inválido`);
    }
  }
  if (heads.every(Boolean)) {
    const common = heads[0].number < heads[1].number ? heads[0].number : heads[1].number;
    try {
      const checkpoints = await Promise.all(clients.map((client, index) =>
        heads[index].number === common ? heads[index] : client.getBlock({ blockNumber: common })));
      if (!checkpoints.every((checkpoint) => validBlock(checkpoint, common))
        || checkpoints[0].hash.toLowerCase() !== checkpoints[1].hash.toLowerCase()) throw new Error("checkpoint divergente");
      pass("ambos os RPCs corroboram checkpoint canônico comum no mínimo das cabeças safe");
    } catch {
      fail("checkpoint canônico comum safe ausente, divergente ou indisponível");
    }
  }

  const client = clients[0];
  // Keep the existing token and treasury checks, but never inspect the wrong chain.
  if (heads[0]) {
    try {
      const code = await client.getCode({ address: cfg.token });
      code && code !== "0x" ? pass("token possui bytecode") : fail("token sem bytecode");
    } catch { fail("falha ao ler bytecode do token"); }
    try {
      const decimals = await client.readContract({ address: cfg.token, abi: erc20Abi, functionName: "decimals" });
      Number(decimals) === EXPECTED_DECIMALS ? pass("decimals() = 6") : fail("decimals() diferente de 6");
    } catch { fail("falha ao ler decimals()"); }
    try {
      const wei = await client.getBalance({ address: cfg.treasuryAddress });
      wei > 0n ? pass(`tesouraria possui ${formatEther(wei)} ETH`) : fail("tesouraria sem ETH Sepolia para gas");
    } catch { fail("falha ao ler saldo ETH da tesouraria"); }
    try {
      const units = await client.readContract({ address: cfg.token, abi: erc20Abi, functionName: "balanceOf", args: [cfg.treasuryAddress] });
      units > 0n ? pass(`tesouraria possui ${formatUnits(units, EXPECTED_DECIMALS)} mUSDC`) : fail("tesouraria sem saldo de Mock USDC");
    } catch { fail("falha ao ler saldo de Mock USDC da tesouraria"); }
  }
  try {
    const response = await fetchRpc(pimlicoBundlerUrl(cfg.pimlicoApiKey), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_supportedEntryPoints", params: [] }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await response.json();
    if (!response.ok || !Array.isArray(body?.result)) fail("Pimlico indisponível ou resposta inválida de eth_supportedEntryPoints");
    else if (body.result.some((entry) => typeof entry === "string" && entry.toLowerCase() === ENTRY_POINT_V06.toLowerCase())) {
      pass("Pimlico Sepolia suporta EntryPoint v0.6");
    } else fail("Pimlico Sepolia não lista EntryPoint v0.6");
  } catch { fail("falha ao consultar o bundler Pimlico"); }

  console.log(failures ? "\nDiagnóstico Sepolia falhou; não prossiga até corrigir as falhas." : "\nDiagnóstico Sepolia concluído sem falhas.");
  return failures === 0;
}

if (isMainScript(import.meta.url)) {
  try {
    loadEnvFiles();
    if (!await runDiagnostics()) process.exitCode = 1;
  }
  catch {
    console.error("FAIL  erro inesperado no diagnóstico; nenhum detalhe do provedor exibido.");
    process.exitCode = 1;
  }
}
