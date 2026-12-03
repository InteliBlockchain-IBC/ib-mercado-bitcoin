// SERVER-ONLY: usa a tesouraria e o segredo do app Privy. Nunca importe em componentes cliente.
import { PrivyClient } from "@privy-io/node";
import { createPrivyAuthAdapter } from "./privy-auth-adapter.ts";
import { createPublicClient, getAddress, http, isAddress, isAddressEqual } from "viem";
import { sepolia } from "viem/chains";
import {
  centsToUnits,
  createSepoliaClients,
  deriveSmartAccountAddress,
  ENTRY_POINT_V06,
  readRpcUpstreams,
  readSepoliaConfig,
  verifyTransfer,
} from "../chain/index.ts";
import type {
  ExpectedTransfer,
  ReceiptReader,
  SmartAccountClient,
  TreasurySender,
  UserOperationReader,
  VerificationResult,
} from "../chain/index.ts";
import type { Direction, SignatureRequest } from "../domain/contracts.ts";
import { BridgeError } from "../domain/money.ts";
import { registerPrivyFactory, SEPOLIA_CHAIN_ID } from "./wallet-provider.ts";
import type { BroadcastPreflightResult, ObservationResult, PersistedOperation, SubmitResult, TransferRoute, WalletProvider } from "./wallet-provider.ts";

type Hex = `0x${string}`;
const HASH_32 = /^0x[0-9a-fA-F]{64}$/;

/** Verificação independente do receipt e do evento Transfer na rede. */
type VerifyTransfer = (clients: readonly [ReceiptReader, ReceiptReader], expected: ExpectedTransfer) => Promise<VerificationResult>;

export interface PrivyProviderDeps {
  /** Endereço do contrato Mock USDC (6 decimais) em Sepolia. */
  token: Hex;
  treasury: TreasurySender;
  publicClient: ReceiptReader;
  confirmationClient: ReceiptReader;
  /** Bundler (Pimlico): `eth_getUserOperationReceipt`. */
  userOperations: UserOperationReader;
  initialize?: () => Promise<void>;
  validateTokenContract?: (token: Hex) => Promise<void>;
  preflightBroadcast?: (operation: PersistedOperation, signedPayload: string) => Promise<BroadcastPreflightResult>;
  broadcast?: (operation: PersistedOperation, signedPayload: string) => Promise<void>;
  /** Injetável em testes; padrão: `verifyTransfer` do módulo chain. */
  verify?: VerifyTransfer;
}

/**
 * Provider da PoC Sepolia (account abstraction ERC-4337, EntryPoint v0.6, sem paymaster).
 * O endereço operacional do usuário é a Coinbase Smart Account; a EOA embedded Privy é só dona/assinante.
 * - `mb_to_wallet`: a tesouraria (EOA server-side) envia `transfer(smartAccount, units)`; o hash fica `submitted`.
 * - `wallet_to_mb`: a operação fica `awaiting_user_signature` até o browser informar o `userOpHash`;
 *   o bundler só descobre o bundle, e `verifyTransfer` valida independentemente o receipt RPC.
 * Em ambos os sentidos, a liquidação depende do receipt e do evento `Transfer` exatos.
 */
export class PrivyWalletProvider implements WalletProvider {
  readonly mode = "privy" as const;
  private resolved: PrivyProviderDeps | null = null;
  private readonly load: () => PrivyProviderDeps;

  constructor(deps: PrivyProviderDeps | (() => PrivyProviderDeps)) {
    this.load = typeof deps === "function" ? deps : () => deps;
  }

  private deps(): PrivyProviderDeps {
    if (!this.resolved) {
      try {
        this.resolved = this.load();
      } catch (error) {
        // readSepoliaConfig só cita nomes de variáveis, nunca valores.
        throw new BridgeError("MISSING_CONFIG", error instanceof Error ? error.message : "Configuração Sepolia inválida.", 503);
      }
    }
    return this.resolved;
  }

  activate(): never {
    throw new BridgeError(
      "WALLET_LINK_REQUIRED",
      "No modo Privy a wallet é vinculada pelo login Privy. Use POST /api/wallet/link com o token de acesso Privy.",
      409,
    );
  }

  async preflightBroadcast(operation: PersistedOperation, signedPayload: string): Promise<BroadcastPreflightResult> {
    if (!operation.token) throw new BridgeError("INVALID_OPERATION", "Operação sem contrato autenticado. A reserva exige conciliação manual.", 409);
    const deps = this.deps();
    if (!deps.broadcast) throw new Error("Transmissão Sepolia indisponível.");
    return deps.preflightBroadcast?.(operation, signedPayload);
  }

  async broadcast(operation: PersistedOperation, signedPayload: string): Promise<void> {
    if (!operation.token) throw new BridgeError("INVALID_OPERATION", "Operação sem contrato autenticado. A reserva exige conciliação manual.", 409);
    const broadcast = this.deps().broadcast;
    if (!broadcast) throw new Error("Transmissão Sepolia indisponível.");
    await broadcast(operation, signedPayload);
  }

  route(direction: Direction, walletAddress: string, amountCents: bigint): TransferRoute {
    const { treasury, token } = this.deps();
    if (!isAddress(walletAddress, { strict: false })) {
      throw new BridgeError("WALLET_INACTIVE", "Vincule a embedded wallet Privy antes de transferir.", 409);
    }
    const wallet = getAddress(walletAddress);
    const treasuryAddress = getAddress(treasury.address);
    return direction === "mb_to_wallet"
      ? { token, from: treasuryAddress, to: wallet, amountUnits: centsToUnits(amountCents) }
      : { token, from: wallet, to: treasuryAddress, amountUnits: centsToUnits(amountCents) };
  }

  async submit(operation: PersistedOperation): Promise<SubmitResult> {
    if (!operation.token) throw new BridgeError("INVALID_OPERATION", "Operação sem contrato autenticado. A reserva exige conciliação manual.", 409);
    if (operation.direction === "wallet_to_mb") {
      const deps = this.deps();
      await deps.initialize?.();
      if (!deps.validateTokenContract) return { status: "awaiting_user_signature" };
      await deps.validateTokenContract(operation.token as Hex);
      return { status: "awaiting_user_signature", tokenValidated: true };
    }
    const { treasury } = this.deps();
    if (!operation.toAddress || operation.amountUnits === null) {
      throw new BridgeError("INVALID_OPERATION", "Operação sem destino ou valor on-chain persistido.", 500);
    }
    const { txHash, signedPayload } = await treasury.prepareTransfer(operation.toAddress as Hex, operation.amountUnits, operation.token as Hex);
    return { status: "submitted", txHash: txHash.toLowerCase(), ...(signedPayload && { signedPayload }) };
  }

  async observe(operation: PersistedOperation, _now: number, persistCandidate: (txHash: string) => void): Promise<ObservationResult> {
    if (!operation.token) return { status: "pending" };
    if (operation.direction === "wallet_to_mb") return this.observeUserOperation(operation, persistCandidate);
    // Sem hash não há o que verificar; a regra de expiração do ledger decide o desfecho.
    if (!operation.txHash || !operation.fromAddress || !operation.toAddress || operation.amountUnits === null) {
      return { status: "pending" };
    }
    const { publicClient, confirmationClient, verify = verifyTransfer } = this.deps();
    const result = await verify([publicClient, confirmationClient], {
      txHash: operation.txHash as Hex,
      token: operation.token as Hex,
      from: operation.fromAddress as Hex,
      to: operation.toAddress as Hex,
      units: operation.amountUnits,
      chainId: SEPOLIA_CHAIN_ID,
    });
    if (result.status === "confirmed") return { status: "confirmed" };
    if (result.status === "failed") return { status: "failed", reason: result.reason };
    return { status: "pending" };
  }

  /**
   * `wallet_to_mb`: o bundler só descobre a transação do bundle. Confirmação ou
   * falha terminal exigem o UserOperationEvent v0.6 exato no receipt RPC; a
   * confirmação também exige um único Transfer no segmento da operação alvo.
   * Resultados negativos sem esse vínculo mantêm a reserva em `unknown`.
   */
  private async observeUserOperation(operation: PersistedOperation, persistCandidate: (txHash: string) => void): Promise<ObservationResult> {
    if (!operation.token || !operation.userOpHash || !operation.fromAddress || !operation.toAddress || operation.amountUnits === null) {
      return { status: "pending" };
    }
    const { publicClient, confirmationClient, userOperations, verify = verifyTransfer } = this.deps();
    const inspect = async (txHash: string): Promise<ObservationResult> => {
      try {
        const result = await verify([publicClient, confirmationClient], {
          txHash: txHash as Hex,
          token: operation.token as Hex,
          from: operation.fromAddress as Hex,
          to: operation.toAddress as Hex,
          units: operation.amountUnits!,
          chainId: SEPOLIA_CHAIN_ID,
          userOperation: { hash: operation.userOpHash as Hex, sender: operation.fromAddress as Hex, entryPoint: ENTRY_POINT_V06 },
        });
        if (result.status === "confirmed") return { status: "confirmed", txHash };
        if (result.status === "failed" && result.failureEvidence === "user_operation") {
          return { status: "failed", reason: result.reason, txHash };
        }
      } catch {
        // Uma fonte indisponível não invalida o localizador nem autoriza liquidação.
      }
      return { status: "pending", candidateTxHash: txHash };
    };
    const retained = new Set([operation.candidateTxHash, ...(operation.candidateTxHistory ?? [])]);
    for (const hash of retained) {
      if (!hash) continue;
      const local = await inspect(hash);
      if (local.status !== "pending") return local;
    }
    let candidate = operation.candidateTxHash;
    let lookupError: unknown;
    let found: string | null = null;
    try {
      const receipt = await userOperations.getUserOperationReceipt(operation.userOpHash as Hex);
      if (receipt) {
        const locator = receipt.receipt?.transactionHash;
        if (typeof locator === "string" && HASH_32.test(locator)) found = locator.toLowerCase();
        else lookupError = new Error("Receipt da UserOperation sem hash de transação válido.");
      }
    } catch (error) { lookupError = error; }
    if (found && !retained.has(found)) {
      // Captura síncrona antes dos RPCs; falha de persistência deve propagar.
      persistCandidate(found);
      candidate = found;
      const local = await inspect(found);
      if (local.status !== "pending") return local;
    }
    if (lookupError && !candidate && !operation.candidateTxHistory?.length) throw lookupError;
    return candidate ? { status: "pending", candidateTxHash: candidate } : { status: "pending" };
  }

  signatureRequest(operation: PersistedOperation): SignatureRequest | null {
    if (operation.direction !== "wallet_to_mb" || operation.status !== "awaiting_user_signature") return null;
    if (!operation.token || !operation.toAddress || !operation.fromAddress || !operation.ownerAddress || operation.amountUnits === null) return null;
    return {
      chainId: SEPOLIA_CHAIN_ID,
      token: getAddress(operation.token),
      to: operation.toAddress,
      amountUnits: operation.amountUnits.toString(),
      smartAccount: operation.fromAddress,
      ownerAddress: operation.ownerAddress,
      entryPoint: "0.6",
    };
  }
}


export function createPrivyWalletProvider(env: NodeJS.ProcessEnv = process.env): PrivyWalletProvider {
  // Construção preguiçosa: a configuração Sepolia só é lida na primeira operação real.
  return new PrivyWalletProvider(() => {
    const config = readSepoliaConfig(env);
    return { token: config.token, ...createSepoliaClients(config) };
  });
}

registerPrivyFactory(() => createPrivyWalletProvider());

// --- Vinculação da embedded wallet ------------------------------------------

/** Subconjunto do `PrivyClient` usado para vincular a wallet; injetável em testes. */
export interface PrivyAuthClient {
  verifyAuthToken(token: string): Promise<{ userId: string }>;
  getUser(userId: string): Promise<{ linkedAccounts: ReadonlyArray<unknown> }>;
}

/**
 * Valida o access token Privy no servidor e devolve o endereço da embedded wallet
 * (`linkedAccounts` com `type: "wallet"` e `walletClientType: "privy"`).
 * Nunca usa endereço enviado pelo cliente.
 */
export async function resolveEmbeddedWalletAddress(client: PrivyAuthClient, accessToken: unknown): Promise<Hex> {
  if (typeof accessToken !== "string" || accessToken.length < 16 || accessToken.length > 4_096) {
    throw new BridgeError("INVALID_PRIVY_TOKEN", "Envie o token de acesso Privy em privyAccessToken.");
  }
  let userId: string;
  try {
    userId = (await client.verifyAuthToken(accessToken)).userId;
  } catch {
    throw new BridgeError("INVALID_PRIVY_TOKEN", "Token de acesso Privy inválido ou expirado. Entre novamente no Privy.", 401);
  }
  const user = await client.getUser(userId);
  for (const linked of user.linkedAccounts) {
    const account = linked as { type?: unknown; walletClientType?: unknown; chainType?: unknown; address?: unknown };
    if (account.type !== "wallet" || account.walletClientType !== "privy") continue;
    if (account.chainType !== undefined && account.chainType !== "ethereum") continue;
    if (typeof account.address === "string" && isAddress(account.address, { strict: false })) {
      return getAddress(account.address);
    }
  }
  throw new BridgeError("EMBEDDED_WALLET_NOT_FOUND", "Nenhuma embedded wallet Privy Ethereum foi encontrada para este usuário. Crie a wallet no login Privy e tente novamente.", 409);
}

/** Resultado da vinculação: EOA embedded (dona/assinante) e Coinbase Smart Account derivada no servidor. */
export interface LinkedSmartAccount {
  ownerAddress: Hex;
  smartAccount: Hex;
}

/**
 * Valida o token Privy, obtém a EOA embedded e deriva a smart account pela factory on-chain.
 * `derive` é injetável (testes); nenhum endereço do cliente é aceito.
 */
export async function resolveLinkedSmartAccount(
  client: PrivyAuthClient,
  accessToken: unknown,
  derive: (ownerEoa: Hex) => Promise<Hex>,
): Promise<LinkedSmartAccount> {
  const ownerAddress = await resolveEmbeddedWalletAddress(client, accessToken);
  let smartAccount: Hex;
  try {
    smartAccount = await derive(ownerAddress);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    console.error("Falha ao derivar a smart account", (error as { name?: unknown } | null)?.name ?? "erro");
    throw new BridgeError("SMART_ACCOUNT_UNAVAILABLE", "Não foi possível calcular o endereço da smart account na Sepolia. Tente novamente.", 502);
  }
  if (!isAddress(smartAccount, { strict: false }) || isAddressEqual(smartAccount, ownerAddress)) {
    throw new BridgeError("SMART_ACCOUNT_UNAVAILABLE", "Endereço de smart account inválido.", 502);
  }
  return { ownerAddress, smartAccount: getAddress(smartAccount) };
}

let smartAccountClient: SmartAccountClient | null = null;

/** Deriva a smart account usando o RPC Sepolia do servidor (`ALCHEMY_RPC_URL`). */
export function getSmartAccountDeriver(env: NodeJS.ProcessEnv = process.env): (ownerEoa: Hex) => Promise<Hex> {
  if (!smartAccountClient) {
    let rpcUrl: string;
    try {
      rpcUrl = readRpcUpstreams(env).rpcUrl;
    } catch (error) {
      throw new BridgeError("MISSING_CONFIG", error instanceof Error ? error.message : "Configuração Sepolia inválida.", 503);
    }
    smartAccountClient = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  }
  const client = smartAccountClient;
  return (ownerEoa) => deriveSmartAccountAddress(client, ownerEoa);
}

let privyAuthClient: PrivyAuthClient | null = null;

export function getPrivyAuthClient(env: NodeJS.ProcessEnv = process.env): PrivyAuthClient {
  if (!privyAuthClient) {
    const appId = env.PRIVY_APP_ID?.trim();
    const secret = env.PRIVY_APP_SECRET?.trim();
    if (!appId || !secret) {
      throw new BridgeError("MISSING_CONFIG", "PRIVY_APP_ID e PRIVY_APP_SECRET devem estar configurados no servidor.", 503);
    }
    privyAuthClient = createPrivyAuthAdapter(new PrivyClient({ appId, appSecret: secret }));
  }
  return privyAuthClient;
}
