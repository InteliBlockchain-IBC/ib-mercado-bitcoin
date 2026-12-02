import { generateKeyPairSync } from "node:crypto";
import { Ledger, type LedgerOptions } from "../../src/lib/domain/ledger.ts";
import { bindReservationIssuer } from "../../src/lib/domain/reservation-store.ts";
import { reservationKeys } from "../../src/lib/server/reservation-key.ts";
import type { WalletProvider } from "../../src/lib/wallet/wallet-provider.ts";
// One explicit issuer per test process preserves identity when a fixture reopens its DB.
const pair = generateKeyPairSync("ed25519");
export const syntheticReservationKeys = reservationKeys(pair.publicKey,pair.privateKey);
export function syntheticLedger(filename: string, provider?: WalletProvider, options: LedgerOptions = {}): Ledger {
  const keys = options.reservationKeys ?? syntheticReservationKeys;
  const ledger = new Ledger(filename,provider,{...options,reservationKeys:keys});
  try {
    bindReservationIssuer(ledger.db,keys.publicKey!,ledger.mode);
    return ledger;
  } catch (error) { ledger.close(); throw error; }
}
