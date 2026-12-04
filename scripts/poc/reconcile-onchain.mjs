// Reconciliação ledger × Sepolia (SOMENTE LEITURA). Não envia transações e não altera o SQLite.
// Uso: npm run reconcile:onchain -- --profile /caminho/absoluto/startup.json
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
// O mesmo perfil privado preservado deve lançar/reiniciar o app e executar esta comparação.
// Sem .env ou alvo padrão; histórico de outro ativo ou saldo sem atribuição é inconclusivo (2).
// Não descobre o servidor ativo nem atribui automaticamente depósitos iniciais/externos.
// Somente leitura; não exige chave privada nem imprime caminhos ou URLs.
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, formatEther, formatUnits, getAddress, http, isAddress } from "viem";
import { sepolia } from "viem/chains";
import { createHash } from "node:crypto";
import { readStartupProfile, assertStartupLedger } from "./startup-profile.mjs";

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

function walletAttributed(history, account, token) {
  let units = 0n;
  let reserved = 0n;
  for (const row of history.iterate(account.id)) {
    if (typeof row.token_address !== "string" || row.token_address.toLowerCase() !== token
      || typeof row.amount_units !== "bigint" || row.amount_units <= 0n) return false;
    const amount = row.amount_units;
    if (row.status === "confirmed") {
      if (row.direction === "mb_to_wallet") units += amount;
      else if (row.direction === "wallet_to_mb") units -= amount;
      else return false;
    } else reserved += amount;
  }
  return reserved === BigInt(account.wallet_reserved) * UNITS_PER_CENT
    && units === (BigInt(account.wallet_cents) + BigInt(account.wallet_reserved)) * UNITS_PER_CENT
      + BigInt(account.wallet_remainder ?? 0);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--profile") {
    console.log("FAIL  Uso: reconcile:onchain -- --profile ARQUIVO_ABSOLUTO.");
    return 2;
  }
  const profile = readStartupProfile(args[1]);
  const { databasePath: dbPath, ledgerId: expectedLedgerId, rpcUrl, tokenAddress: token, treasuryAddress: treasury, mode } = profile;
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    db.exec("BEGIN");
    assertStartupLedger(db, profile);
    const accountQuery = db.prepare(`SELECT id, email, wallet_address, owner_address, wallet_cents, wallet_reserved, wallet_remainder
      FROM accounts WHERE wallet_address IS NOT NULL AND owner_address IS NOT NULL ORDER BY email`);
    accountQuery.setReadBigInts(true);
    const accounts = accountQuery.all();
    if (accounts.length === 0) {
      console.log("FAIL  Nenhuma conta vinculada para comparar; reconciliação inconclusiva, não certificada.");
      return 2;
    }
    const history = db.prepare(`SELECT direction,status,amount_units,token_address FROM transfers WHERE account_id=?
      AND (status='confirmed' OR (direction='wallet_to_mb' AND status IN ('processing','awaiting_user_signature','submitted','unknown')))`);
    history.setReadBigInts(true);
    const selectedToken = token.toLowerCase();
    for (const account of accounts) {
      if (!walletAttributed(history, account, selectedToken)) {
        console.log("FAIL  Histórico/saldo da wallet sem atribuição completa ao token do perfil; resultado inconclusivo.");
        return 2;
      }
    }
    db.exec("COMMIT");
    console.log(`Alvo explícito fornecido: ledger ${expectedLedgerId}, token ${getAddress(token)}, modo ${mode}, RPC SHA-256 ${createHash("sha256").update(rpcUrl).digest("hex")}.`);
    console.log("Info  Comparação restrita ao perfil preservado; use o mesmo arquivo no launcher e no restart, não um .env alterado.");
    const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { retryCount: 2, timeout: 20_000 }) });
    const chainId = await client.getChainId();
    if (chainId !== SEPOLIA_CHAIN_ID) {
      console.log(`FAIL  chainId = ${chainId}, esperado ${SEPOLIA_CHAIN_ID}.`);
      return 2;
    }
    const tokenAddress = getAddress(token);
    const balanceOf = (address) => client.readContract({ address: tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [address] });

    console.log("\n== Tesouraria ==");
    const [eth, treasuryUnits] = await Promise.all([client.getBalance({ address: treasury }), balanceOf(treasury)]);
    console.log(`${getAddress(treasury)}  ${fmt(treasuryUnits)} mUSDC  ${formatEther(eth)} ETH`);

    const openByAccount = new Map(
      db.prepare(`SELECT account_id, COUNT(*) AS n FROM transfers
        WHERE status IN ('processing', 'awaiting_user_signature', 'submitted', 'unknown') GROUP BY account_id`).all()
        .map((row) => [row.account_id, Number(row.n)]),
    );

    console.log(`\n== Contas com smart account vinculada (${accounts.length}) ==`);
    let divergent = 0;
    let inconclusive = false;
    for (const account of accounts) {
      const smart = String(account.wallet_address);
      const available = BigInt(account.wallet_cents) * UNITS_PER_CENT;
      const reserved = BigInt(account.wallet_reserved) * UNITS_PER_CENT;
      const remainder = BigInt(account.wallet_remainder ?? 0);
      const ledgerUnits = available + reserved + remainder;
      let line = `${maskEmail(account.email)}  ${isAddress(smart, { strict: false }) ? getAddress(smart) : smart}\n`
        + `    ledger: disponível ${fmt(available + remainder)} + reservado ${fmt(reserved)} = ${fmt(ledgerUnits)} mUSDC`;
      try {
        const chainUnits = await balanceOf(smart);
        const ok = chainUnits === ledgerUnits;
        if (!ok) divergent += 1;
        line += `\n    on-chain: ${fmt(chainUnits)} mUSDC  -> ${ok ? "OK" : `DIVERGENTE (diferença ${fmt(chainUnits - ledgerUnits)})`}`;
      } catch (error) {
        inconclusive = true;
        line += `\n    on-chain: erro ao consultar (${safeError(error)})  -> INCONCLUSIVO`;
      }
      const open = openByAccount.get(account.id) ?? 0;
      if (open > 0) line += `\n    aviso: ${open} operação(ões) em aberto; a divergência pode ser transitória.`;
      console.log(line);
    }
    if (inconclusive) {
      console.log("\nFAIL  Consulta incompleta; não há comparação conclusiva para todas as contas.");
      return 2;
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
