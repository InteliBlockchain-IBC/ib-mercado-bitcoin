// SERVER-ONLY: traduz somente respostas verificadas/buscadas pelo SDK oficial.
import type { PrivyClient } from "@privy-io/node";
import { BridgeError } from "../domain/money.ts";
import type { PrivyAuthClient } from "./privy-wallet-provider.ts";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BridgeError("PRIVY_UNAVAILABLE", "Resposta de identidade Privy inválida.", 502);
  }
  return value as Record<string, unknown>;
}

function normalizeAccount(value: unknown): Record<string, unknown> {
  const account = record(value);
  if (typeof account.type !== "string" || "walletClientType" in account || "chainType" in account) {
    throw new BridgeError("PRIVY_UNAVAILABLE", "Resposta de identidade Privy inválida.", 502);
  }
  if (account.type !== "wallet") return { type: account.type };
  if (typeof account.address !== "string" || typeof account.chain_type !== "string"
    || (account.wallet_client_type !== undefined && typeof account.wallet_client_type !== "string")) {
    throw new BridgeError("PRIVY_UNAVAILABLE", "Resposta de identidade Privy inválida.", 502);
  }
  return {
    type: account.type,
    walletClientType: account.wallet_client_type,
    chainType: account.chain_type,
    address: account.address,
  };
}

/** @privy-io/node 0.42.0 uses snake_case on both claims and REST resources. */
export function createPrivyAuthAdapter(client: PrivyClient): PrivyAuthClient {
  return {
    async verifyAuthToken(token) {
      // The pinned SDK takes a string here, unlike newer documentation examples.
      const claims = await client.utils().auth().verifyAccessToken(token);
      if (typeof claims.user_id !== "string" || !claims.user_id.trim()) {
        throw new Error("Identidade Privy inválida.");
      }
      return { userId: claims.user_id };
    },
    async getUser(userId) {
      // get({id_token}) parses an identity JWT, not a server lookup by verified DID.
      const user = record(await client.users()._get(userId));
      if (user.id !== userId || !Array.isArray(user.linked_accounts) || "linkedAccounts" in user) {
        throw new BridgeError("PRIVY_UNAVAILABLE", "Resposta de identidade Privy inválida.", 502);
      }
      return { linkedAccounts: user.linked_accounts.map(normalizeAccount) };
    },
  };
}
