import { openSync, fstatSync, readFileSync, closeSync } from "node:fs";
import { isAbsolute, parse, sep } from "node:path";

const invalid = () => new Error("Perfil de startup inválido ou indisponível.");
const fields = ["schema", "mode", "databasePath", "ledgerId", "rpcUrl", "confirmationRpcUrl", "tokenAddress", "treasuryAddress"];
const address = /^0x[0-9a-fA-F]{40}$/;
function fullyQualifiedPath(value) {
  // Windows \path and /path are rooted but still depend on the current drive.
  return isAbsolute(value) && (sep !== "\\" || parse(value).root.length > 1);
}
function rpcOrigin(value) {
  if (typeof value !== "string" || value !== value.trim()) throw invalid();
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.hostname || url.hash) throw invalid();
  return `${url.hostname.toLowerCase().replace(/\.+$/, "")}:${url.port || "443"}`;
}

/** Read only the retained file; never load dotenv or expose parser/path details. */
export function readStartupProfile(absolutePath) {
  let fd;
  try {
    if (typeof absolutePath !== "string" || !fullyQualifiedPath(absolutePath)) throw invalid();
    fd = openSync(absolutePath, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384) throw invalid();
    const profile = JSON.parse(readFileSync(fd, "utf8").replace(/^\uFEFF/, ""));
    if (!profile || Array.isArray(profile) || typeof profile !== "object" || Object.keys(profile).length !== fields.length || fields.some(key => !Object.hasOwn(profile, key))) throw invalid();
    if (profile.schema !== "mbwb.poc.startup-profile.v1" || !["development", "production", "test"].includes(profile.mode)) throw invalid();
    if (typeof profile.databasePath !== "string" || !fullyQualifiedPath(profile.databasePath) || profile.databasePath.includes("\0") || profile.databasePath !== profile.databasePath.trim()) throw invalid();
    if (typeof profile.ledgerId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(profile.ledgerId)) throw invalid();
    if (rpcOrigin(profile.rpcUrl) === rpcOrigin(profile.confirmationRpcUrl)) throw invalid();
    for (const key of ["tokenAddress", "treasuryAddress"]) {
      if (typeof profile[key] !== "string" || !address.test(profile[key]) || /^0x0{40}$/i.test(profile[key])) throw invalid();
      profile[key] = profile[key].toLowerCase();
    }
    return Object.freeze(profile);
  } catch { throw invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function startupEnvironment(profile, baseEnv) {
  return { ...baseEnv, NODE_ENV: profile.mode, WALLET_PROVIDER: "privy", MB_DATABASE_PATH: profile.databasePath,
    ALCHEMY_RPC_URL: profile.rpcUrl, CONFIRMATION_RPC_URL: profile.confirmationRpcUrl,
    MOCK_USDC_ADDRESS: profile.tokenAddress, TREASURY_ADDRESS: profile.treasuryAddress };
}

/** Only SELECTs against an already opened database; caller controls readonly open. */
export function assertStartupLedger(db, profile) {
  try {
    const mode = db.prepare("SELECT mode FROM ledger_mode WHERE id=1").get();
    const issuer = db.prepare("SELECT ledger_id, mode FROM reservation_issuer WHERE id=1").get();
    if (mode?.mode !== "privy" || issuer?.mode !== "privy" || issuer.ledger_id !== profile.ledgerId) throw invalid();
  } catch { throw invalid(); }
}
