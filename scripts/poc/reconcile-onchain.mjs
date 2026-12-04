// Reconciliação ledger × Sepolia (SOMENTE LEITURA). Não envia transações e não altera o SQLite.
// Uso: npm run reconcile:onchain
//
// Para cada conta com smart account vinculada compara o saldo de wallet do ledger
// (wallet_cents + wallet_reserved, em centavos, + wallet_remainder em micros = unidades de 6 casas)
// com `balanceOf(smartAccount)` do Mock USDC na Sepolia. Imprime também os saldos on-chain da
// tesouraria e um resumo das transferências por status. Sai com código 1 se houver divergência.
//
// Limitações conhecidas:
// - Depósitos feitos fora do app diretamente na smart account (ex.: mint/transfer manual) aparecem
//   como DIVERGENTE, pois o ledger só registra movimentos originados no bridge.
// - Operações em aberto (processing/submitted/unknown/awaiting_user_signature) podem divergir de forma
//   transitória: a rede já liquidou e o observador ainda não. Elas são sinalizadas na linha da conta.
//
// Alvo explícito capturado da configuração de startup, não do .env atual.
// Exige POC_RECONCILE_DATABASE_PATH absoluto, POC_RECONCILE_LEDGER_ID,
// POC_RECONCILE_RPC_URL e POC_RECONCILE_TOKEN_ADDRESS. Não descobre o servidor ativo.
// Somente leitura; não exige chave privada nem imprime caminhos ou URLs.
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, formatEther, formatUnits, getAddress, http, isAddress } from "viem";
import { sepolia } from "viem/chains";
import { createHash } from "node:crypto";

const DECIMALS = 6;
const UNITS_PER_CENT = 10_000n;
const SEPOLIA_CHAIN_ID = 11155111;
const OPEN_STATUSES = new Set(["processing", "awaiting_user_signature", "submitted", "unknown"]);

const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
];

/** Mensagem de erro segura: só o nome do tipo, para não vazar URL/chave embutida. */
const safeError = (error) => (error && typeof error === "object" && "name" in error ? String(error.name) : "erro");

/** `isaac@example.com` -> `is***@example.com`. */
function maskEmail(email) {
  const [local, domain] = String(email).split("@");
  if (!domain) return "***";
  return `${local.slice(0, 2)}***@${domain}`;
}

const fmt = (units) => formatUnits(units, DECIMALS);

async function main() {
  // Sem modo explícito, não é possível distinguir next dev de next start com segurança.
  const mode = process.env.NODE_ENV;
  if (!["development", "production", "test"].includes(mode)) {
    console.log("FAIL  NODE_ENV explícito obrigatório: development, production ou test.");
    return 2;
  }
  if (process.env.WALLET_PROVIDER !== "privy") {
    console.log("FAIL  WALLET_PROVIDER=privy obrigatório para reconciliar Sepolia.");
    return 2;
  }
  const dbPath = process.env.POC_RECONCILE_DATABASE_PATH?.trim();
  const expectedLedgerId = process.env.POC_RECONCILE_LEDGER_ID?.trim();
  const rpcUrl = process.env.POC_RECONCILE_RPC_URL?.trim();
  const token = process.env.POC_RECONCILE_TOKEN_ADDRESS?.trim();
  const treasury = process.env.POC_RECONCILE_TREASURY_ADDRESS?.trim();
  let rpcOk = false;
  try {
    rpcOk = !!rpcUrl && new URL(rpcUrl).protocol === "https:";
  } catch {}
  if (!rpcOk || !token || !isAddress(token, { strict: false }) || /^0x0{40}$/i.test(token)
    || !expectedLedgerId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(expectedLedgerId)) {
    console.log("FAIL  Alvo explícito de startup obrigatório: POC_RECONCILE_LEDGER_ID, POC_RECONCILE_RPC_URL (HTTPS) e POC_RECONCILE_TOKEN_ADDRESS (não zero).");
    return 2;
  }

  if (!dbPath || !isAbsolute(dbPath) || !existsSync(dbPath)) {
    console.log("FAIL  POC_RECONCILE_DATABASE_PATH absoluto e existente é obrigatório; não há alvo padrão ou leitura de .env.");
    return 2;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    const hasMode = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'ledger_mode'").get();
    const storedMode = hasMode ? db.prepare("SELECT mode FROM ledger_mode WHERE id = 1").get()?.mode : undefined;
    if (storedMode !== "privy") {
      console.log("FAIL  SQLite deve estar vinculado a privy em ledger_mode (id=1).");
      return 2;
    }
    const hasIssuer = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reservation_issuer'").get();
    const issuer = hasIssuer ? db.prepare("SELECT ledger_id,mode FROM reservation_issuer WHERE id=1").get() : undefined;
    if (!issuer || issuer.mode !== "privy" || issuer.ledger_id !== expectedLedgerId) {
      console.log("FAIL  POC_RECONCILE_LEDGER_ID não corresponde à identidade privy do SQLite fornecido.");
      return 2;
    }
    const accounts = db.prepare(`SELECT id, email, wallet_address, owner_address, wallet_cents, wallet_reserved, wallet_remainder
      FROM accounts WHERE wallet_address IS NOT NULL AND owner_address IS NOT NULL ORDER BY email`).all();
    if (accounts.length === 0) {
      console.log("FAIL  Nenhuma conta vinculada para comparar; reconciliação inconclusiva, não certificada.");
      return 2;
    }
    console.log(`Alvo explícito fornecido: ledger ${expectedLedgerId}, token ${getAddress(token)}, modo ${mode}, RPC SHA-256 ${createHash("sha256").update(rpcUrl).digest("hex")}.`);
    console.log("Info  Não descobre o processo ativo nem relê .env; use valores preservados da inicialização correspondente.");
    const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { retryCount: 2, timeout: 20_000 }) });
    const chainId = await client.getChainId();
    if (chainId !== SEPOLIA_CHAIN_ID) {
      console.log(`FAIL  chainId = ${chainId}, esperado ${SEPOLIA_CHAIN_ID}.`);
      return 2;
    }
    const tokenAddress = getAddress(token);
    const balanceOf = (address) => client.readContract({ address: tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [address] });

    console.log("\n== Tesouraria ==");
    if (treasury && isAddress(treasury, { strict: false })) {
      const [eth, units] = await Promise.all([client.getBalance({ address: treasury }), balanceOf(treasury)]);
      console.log(`${getAddress(treasury)}  ${fmt(units)} mUSDC  ${formatEther(eth)} ETH`);
    } else {
      console.log("TREASURY_ADDRESS ausente ou inválido; saldos da tesouraria não consultados.");
    }

    const openByAccount = new Map(
      db.prepare(`SELECT account_id, COUNT(*) AS n FROM transfers
        WHERE status IN ('processing', 'awaiting_user_signature', 'submitted', 'unknown') GROUP BY account_id`).all()
        .map((row) => [row.account_id, Number(row.n)]),
    );

    console.log(`\n== Contas com smart account vinculada (${accounts.length}) ==`);
    let divergent = 0;
    for (const account of accounts) {
      const smart = String(account.wallet_address);
      const available = BigInt(account.wallet_cents) * UNITS_PER_CENT;
      const reserved = BigInt(account.wallet_reserved) * UNITS_PER_CENT;
      const remainder = BigInt(account.wallet_remainder ?? 0);
      const ledgerUnits = available + reserved + remainder;
      let line = `${maskEmail(account.email)}  ${isAddress(smart, { strict: false }) ? getAddress(smart) : smart}\n`
        + `    ledger: disponível ${fmt(available + remainder)} + reservado ${fmt(reserved)} = ${fmt(ledgerUnits)} mUSDC`;
      let ok = false;
      try {
        const chainUnits = await balanceOf(smart);
        ok = chainUnits === ledgerUnits;
        line += `\n    on-chain: ${fmt(chainUnits)} mUSDC  -> ${ok ? "OK" : `DIVERGENTE (diferença ${fmt(chainUnits - ledgerUnits)})`}`;
      } catch (error) {
        line += `\n    on-chain: erro ao consultar (${safeError(error)})  -> DIVERGENTE`;
      }
      const open = openByAccount.get(account.id) ?? 0;
      if (open > 0) line += `\n    aviso: ${open} operação(ões) em aberto; a divergência pode ser transitória.`;
      if (!ok) divergent += 1;
      console.log(line);
    }

    console.log("\n== Transferências por status ==");
    const summary = db.prepare(`SELECT direction, status, COUNT(*) AS n, SUM(amount_cents) AS cents
      FROM transfers GROUP BY direction, status ORDER BY direction, status`).all();
    if (summary.length === 0) console.log("(nenhuma)");
    for (const row of summary) {
      const cents = BigInt(row.cents ?? 0);
      const flag = OPEN_STATUSES.has(String(row.status)) ? " (em aberto)" : "";
      console.log(`${String(row.direction).padEnd(13)} ${String(row.status).padEnd(24)} ${String(row.n).padStart(4)}  ${fmt(cents * UNITS_PER_CENT)} mUSDC${flag}`);
    }

    console.log(divergent > 0
      ? `\n${divergent} conta(s) DIVERGENTE(s). Depósitos externos na smart account também aparecem como divergência.`
      : "\nLedger e Sepolia conciliados para o alvo explícito fornecido.");
    return divergent > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.log(`FAIL  erro inesperado (${safeError(error)})`);
  process.exitCode = 2;
}
