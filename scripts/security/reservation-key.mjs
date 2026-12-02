import { DatabaseSync } from "node:sqlite";
import { loadReservationKeys } from "../../src/lib/server/reservation-key.ts";
import { createReservationKeyFiles, exportReservationPublicKey } from "../../src/lib/server/reservation-key-files.ts";
import { bindReservationIssuer } from "../../src/lib/domain/reservation-store.ts";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

try {
  const [command,...args] = process.argv.slice(2);
  const allowed = command === "bind" ? ["--database","--public","--mode"] : ["--private","--public"];
  if (!["create","export-public","bind"].includes(command) || args.length !== allowed.length*2) throw new Error("Use create/export-public --private P --public U ou bind --database D --public U --mode simulated|privy.");
  const options = Object.fromEntries(Array.from({length:args.length/2},(_,i) => [args[i*2],args[i*2+1]]));
  if (allowed.some(key => !options[key]) || Object.keys(options).some(key => !allowed.includes(key))) throw new Error("Opções inválidas.");
  if (command === "create") createReservationKeyFiles(options["--private"],options["--public"]);
  else if (command === "export-public") exportReservationPublicKey(options["--private"],options["--public"]);
  else {
    if (!["simulated","privy"].includes(options["--mode"])) throw new Error("Modo inválido.");
    const publicKey = loadReservationKeys({ MB_RESERVATION_VERIFY_KEY_PATH: options["--public"] }).publicKey;
    if (!publicKey) throw new Error("Chave pública Ed25519 inválida.");
    mkdirSync(dirname(resolve(options["--database"])), { recursive: true });
    const db = new DatabaseSync(options["--database"]);
    try { db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;"); console.log(JSON.stringify(bindReservationIssuer(db,publicKey,options["--mode"]))); }
    finally { db.close(); }
  }
} catch (error) { console.error(error instanceof Error ? error.message : "Falha ao configurar emissor."); process.exitCode = 2; }
