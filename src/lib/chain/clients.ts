// SERVER-ONLY: este módulo lê a chave privada da tesouraria. Nunca importe de
// componentes cliente ("use client") nem exponha seus valores ao browser.
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  defineTransaction,
  defineTransactionReceipt,
  transactionType,
  type RpcTransaction,
  type RpcTransactionReceipt,
  type Transport,
  http,
  isAddress,
  isAddressEqual,
  keccak256,
  type Hex,
  type PublicClient,
} from "viem";
import { createBundlerClient, type RpcUserOperation } from "viem/account-abstraction";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import type { ReceiptReader } from "./receipt-verifier.ts";
import { createUserOperationReader, ENTRY_POINT_V06, type UserOperationReader } from "./smart-account.ts";
import { createTreasurySender, type TreasurySender } from "./treasury-sender.ts";
import { mockUsdcAbi, MOCK_USDC_DECIMALS } from "./mock-usdc.ts";
import { BridgeError } from "../domain/money.ts";
import type { BroadcastPreflightResult, PersistedOperation } from "../wallet/wallet-provider.ts";

export interface SepoliaConfig {
  rpcUrl: string;
  confirmationRpcUrl: string;
  /** Chave do bundler Pimlico (somente servidor). Use `pimlicoBundlerUrl()` para montar a URL. */
  pimlicoApiKey: string;
  token: `0x${string}`;
  treasuryAddress: `0x${string}`;
  treasuryPrivateKey: `0x${string}`;
}

const ZERO_ADDRESS = /^0x0{40}$/i;
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;
const ZERO_KEY = /^0x0{64}$/i;
/** Formato aceito para a chave Pimlico (ex.: `pim_...`); nunca é exibida em mensagens. */
const PIMLICO_KEY = /^[A-Za-z0-9_-]{8,256}$/;

/** URL do bundler Pimlico em Sepolia. Contém a chave: nunca registre nem devolva ao cliente. */
export function pimlicoBundlerUrl(apiKey: string): string {
  return `https://api.pimlico.io/v2/sepolia/rpc?apikey=${encodeURIComponent(apiKey)}`;
}

/** Upstreams usados pelo proxy JSON-RPC do browser (somente servidor). */
export interface RpcUpstreams {
  rpcUrl: string;
  bundlerUrl: string;
}

/**
 * Lê apenas `ALCHEMY_RPC_URL` e `PIMLICO_API_KEY` (o proxy não precisa da tesouraria).
 * As mensagens citam somente os nomes das variáveis.
 */
export function readRpcUpstreams(env: Readonly<Record<string, string | undefined>> = process.env): RpcUpstreams {
  const rpcUrl = env.ALCHEMY_RPC_URL?.trim();
  const apiKey = env.PIMLICO_API_KEY?.trim();
  const errors: string[] = [];
  if (!validHttpsUrl(rpcUrl)) errors.push("ALCHEMY_RPC_URL deve ser uma URL HTTPS válida.");
  if (!apiKey || !PIMLICO_KEY.test(apiKey)) errors.push("PIMLICO_API_KEY deve estar configurada (8 a 256 caracteres [A-Za-z0-9_-]).");
  if (errors.length > 0 || !rpcUrl || !apiKey) throw new Error(`Configuração Sepolia inválida: ${errors.join(" ")}`);
  return { rpcUrl, bundlerUrl: pimlicoBundlerUrl(apiKey) };
}

function validAddress(value: string | undefined): value is `0x${string}` {
  return typeof value === "string" && isAddress(value, { strict: false }) && !ZERO_ADDRESS.test(value);
}

function validHttpsUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function rpcOrigin(value: string): string {
  const url = new URL(value);
  // DNS trailing dots, case, credentials, default ports and paths cannot turn
  // one upstream origin into two independent confirmation sources.
  return `${url.hostname.toLowerCase().replace(/\.+$/, "")}:${url.port || "443"}`;
}

export function readConfirmationRpcConfig(env: Readonly<Record<string, string | undefined>> = process.env): {
  rpcUrl: string; confirmationRpcUrl: string;
} {
  const rpcUrl = env.ALCHEMY_RPC_URL?.trim();
  const confirmationRpcUrl = env.CONFIRMATION_RPC_URL?.trim();
  const errors: string[] = [];
  if (!validHttpsUrl(rpcUrl)) errors.push("ALCHEMY_RPC_URL deve ser uma URL HTTPS válida.");
  if (!validHttpsUrl(confirmationRpcUrl)) errors.push("CONFIRMATION_RPC_URL deve ser uma URL HTTPS válida.");
  if (validHttpsUrl(rpcUrl) && validHttpsUrl(confirmationRpcUrl) && rpcOrigin(rpcUrl) === rpcOrigin(confirmationRpcUrl)) {
    errors.push("CONFIRMATION_RPC_URL deve ter origem distinta de ALCHEMY_RPC_URL.");
  }
  if (errors.length || !rpcUrl || !confirmationRpcUrl) throw new Error(`Configuração Sepolia inválida: ${errors.join(" ")}`);
  return { rpcUrl, confirmationRpcUrl };
}

const RPC_QUANTITY = /^0x[0-9a-f]+$/i;
const TRANSACTION_QUANTITIES = [
  "blockNumber", "blockTimestamp", "chainId", "gas", "gasPrice", "maxFeePerGas",
  "maxPriorityFeePerGas", "maxFeePerBlobGas", "nonce", "transactionIndex", "value", "v", "yParity",
] as const;
const NULLABLE_TRANSACTION_QUANTITIES = ["blockNumber", "blockTimestamp", "transactionIndex"] as const;
const RECEIPT_QUANTITIES = [
  "blockNumber", "blockTimestamp", "cumulativeGasUsed", "effectiveGasPrice",
  "gasUsed", "transactionIndex", "blobGasPrice", "blobGasUsed",
] as const;
const LOG_QUANTITIES = ["blockNumber", "blockTimestamp", "logIndex", "transactionIndex"] as const;
const NULLABLE_LOG_QUANTITIES = ["blockNumber", "blockTimestamp", "logIndex", "transactionIndex"] as const;
const AUTHORIZATION_QUANTITIES = ["chainId", "nonce", "yParity", "v"] as const;
const OPTIONAL_TIMESTAMP = ["blockTimestamp"] as const;
const BLOCK_QUANTITIES = [
  "baseFeePerGas", "blobGasUsed", "difficulty", "excessBlobGas", "gasLimit",
  "gasUsed", "number", "size", "timestamp", "totalDifficulty",
] as const;
const NULLABLE_BLOCK_QUANTITIES = ["number", "baseFeePerGas", "totalDifficulty", "blobGasUsed", "excessBlobGas"] as const;

function assertRpcQuantity(value: unknown): void {
  // Never let BigInt/Number coerce arrays, booleans, decimal strings or whitespace.
  // Padded hexadecimal encodings remain equivalent provider evidence.
  if (typeof value !== "string" || !RPC_QUANTITY.test(value)) {
    throw new Error("Quantidade RPC inválida.");
  }
}

function rpcRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Objeto RPC inválido.");
  return value as Record<string, unknown>;
}

function assertRpcQuantities(raw: Record<string, unknown>, fields: readonly string[], nullable?: readonly string[]): void {
  for (const field of fields) {
    const value = raw[field];
    // Preserve absence for the verifier's required/optional-field policy.
    if (value === undefined || (value === null && nullable?.includes(field))) continue;
    assertRpcQuantity(value);
  }
}

function assertRpcTransaction(value: unknown): void {
  const raw = rpcRecord(value);
  assertRpcQuantities(raw, TRANSACTION_QUANTITIES, NULLABLE_TRANSACTION_QUANTITIES);
  if (Array.isArray(raw.authorizationList)) {
    for (const authorization of raw.authorizationList) {
      const item = rpcRecord(authorization);
      assertRpcQuantities(item, AUTHORIZATION_QUANTITIES);
      // viem drops authorization v. Reject contradictions before that evidence
      // disappears; 0/1 and 27/28 are the supported equivalent parity forms.
      if (item.v !== undefined) {
        if (typeof item.yParity !== "string") throw new Error("Paridade de autorização RPC inválida.");
        const parity = BigInt(item.yParity);
        const v = BigInt(item.v as string);
        if (parity > 1n || (v !== parity && v !== parity + 27n)) {
          throw new Error("Paridade de autorização RPC incoerente.");
        }
      }
    }
  }
}

/** Validate the wire result before viem can coerce quantities or discard fields. */
function assertRpcEvidence(method: string, value: unknown): void {
  if (method === "eth_chainId") {
    assertRpcQuantity(value);
    return;
  }
  if (value === null) return; // A missing transaction/receipt/block is not evidence.
  if (method === "eth_getTransactionByHash") assertRpcTransaction(value);
  else if (method === "eth_getTransactionReceipt") {
    const raw = rpcRecord(value);
    assertRpcQuantities(raw, RECEIPT_QUANTITIES, OPTIONAL_TIMESTAMP);
    if (Array.isArray(raw.logs)) {
      for (const log of raw.logs) {
        assertRpcQuantities(rpcRecord(log), LOG_QUANTITIES, NULLABLE_LOG_QUANTITIES);
      }
    }
  } else if (method === "eth_getBlockByNumber" || method === "eth_getBlockByHash") {
    const raw = rpcRecord(value);
    assertRpcQuantities(raw, BLOCK_QUANTITIES, NULLABLE_BLOCK_QUANTITIES);
    if (Array.isArray(raw.transactions)) {
      for (const transaction of raw.transactions) {
        if (typeof transaction !== "string") assertRpcTransaction(transaction);
      }
    }
  }
}

function optionalRpcQuantity(value: unknown): bigint | null | undefined {
  return value == null ? value : BigInt(value as string);
}

/** Execution API type bytes may be padded (0x02) or quantities (0x2).
 * Absence/null survive; malformed values must never alias formatted type names. */
function normalizeRpcTransactionType(value: string | null | undefined) {
  if (value == null) return value;
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,2}$/.test(value)) {
    throw new Error("Tipo de transação RPC inválido.");
  }
  const key = `0x${Number.parseInt(value.slice(2), 16).toString(16)}`;
  return Object.hasOwn(transactionType, key) ? transactionType[key as keyof typeof transactionType] : value;
}

/** Preserve wire absence before viem's null defaults erase it, while rejecting
 * malformed supplied quantities at the transport boundary before any formatter. */
export function createConfirmationClient(rpcUrl: string, transport: Transport = http(rpcUrl, { retryCount: 0 })): ReceiptReader & PublicClient {
  const guardedTransport: Transport = (options) => {
    const upstream = transport(options);
    return {
      ...upstream,
      // This wrapper validates but never transforms the generic RPC result.
      request: (async (args, requestOptions) => {
        const result = await upstream.request(args, requestOptions);
        assertRpcEvidence(args.method, result);
        return result;
      }) as typeof upstream.request,
    };
  };
  return createPublicClient({
    chain: {
      ...sepolia,
      formatters: {
        transaction: defineTransaction({
          format(raw: Omit<RpcTransaction, "yParity" | "type"> & { type?: string | null; yParity?: unknown }) {
            const type = normalizeRpcTransactionType(raw.type);
            return {
              to: raw.to,
              type,
              typeHex: raw.type,
              // viem omits inapplicable fee fields. Keep supplied contradictions
              // visible to the verifier instead of silently dropping evidence.
              gasPrice: optionalRpcQuantity(raw.gasPrice),
              maxFeePerGas: optionalRpcQuantity(raw.maxFeePerGas),
              maxPriorityFeePerGas: optionalRpcQuantity(raw.maxPriorityFeePerGas),
              maxFeePerBlobGas: optionalRpcQuantity(raw.maxFeePerBlobGas),
              accessList: raw.accessList,
              ...(type === "legacy"
                ? { yParity: raw.yParity == null ? raw.yParity : Number(raw.yParity) } : {}),
            };
          },
        }),
        transactionReceipt: defineTransactionReceipt({
          format(raw: Omit<RpcTransactionReceipt, "type" | "status"> & { type?: string | null; status?: unknown }) {
            // viem indexes receiptStatuses with the raw value, coercing arrays
            // into valid keys. Only its supported wire strings may be evidence.
            if (raw.status !== "0x0" && raw.status !== "0x1") {
              throw new Error("Status de recibo RPC inválido.");
            }
            return {
              to: raw.to,
              type: normalizeRpcTransactionType(raw.type),
            };
          },
        }),
      },
    },
    transport: guardedTransport,
  }) as unknown as ReceiptReader & PublicClient;
}

/**
 * Lê e valida a configuração Sepolia. As mensagens de erro citam apenas o nome
 * das variáveis, nunca seus valores.
 */
export function readSepoliaConfig(env: Readonly<Record<string, string | undefined>> = process.env): SepoliaConfig {
  const { rpcUrl, confirmationRpcUrl } = readConfirmationRpcConfig(env);
  const token = env.MOCK_USDC_ADDRESS?.trim();
  const treasuryAddress = env.TREASURY_ADDRESS?.trim();
  const treasuryPrivateKey = env.TREASURY_PRIVATE_KEY?.trim();
  const pimlicoApiKey = env.PIMLICO_API_KEY?.trim();

  const errors: string[] = [];
  if (!pimlicoApiKey || !PIMLICO_KEY.test(pimlicoApiKey)) {
    errors.push("PIMLICO_API_KEY deve estar configurada (8 a 256 caracteres [A-Za-z0-9_-]).");
  }
  if (!validAddress(token)) errors.push("MOCK_USDC_ADDRESS deve ser um endereço Ethereum não nulo.");
  if (!validAddress(treasuryAddress)) errors.push("TREASURY_ADDRESS deve ser um endereço Ethereum não nulo.");
  const keyOk =
    typeof treasuryPrivateKey === "string" && PRIVATE_KEY.test(treasuryPrivateKey) && !ZERO_KEY.test(treasuryPrivateKey);
  if (!keyOk) {
    errors.push("TREASURY_PRIVATE_KEY deve ser 0x seguido de 64 caracteres hexadecimais e não pode ser nula.");
  }
  if (errors.length > 0 || !rpcUrl || !confirmationRpcUrl || !pimlicoApiKey || !token || !treasuryAddress || !treasuryPrivateKey) {
    throw new Error(`Configuração Sepolia inválida: ${errors.join(" ")}`);
  }

  const key = treasuryPrivateKey as `0x${string}`;
  let derived: `0x${string}`;
  try {
    derived = privateKeyToAccount(key).address;
  } catch {
    throw new Error("Configuração Sepolia inválida: TREASURY_PRIVATE_KEY não é uma chave secp256k1 válida.");
  }
  if (!isAddressEqual(derived, treasuryAddress as `0x${string}`)) {
    throw new Error("Configuração Sepolia inválida: TREASURY_PRIVATE_KEY não corresponde a TREASURY_ADDRESS.");
  }

  return {
    rpcUrl,
    confirmationRpcUrl,
    pimlicoApiKey,
    token: token as `0x${string}`,
    treasuryAddress: derived, // forma checksum
    treasuryPrivateKey: key,
  };
}

export function createSepoliaClients(cfg: SepoliaConfig): {
  publicClient: ReceiptReader & PublicClient;
  confirmationClient: ReceiptReader & PublicClient;
  treasury: TreasurySender;
  userOperations: UserOperationReader;
  initialize(): Promise<void>;
  validateTokenContract(token: Hex): Promise<void>;
  preflightBroadcast(operation: PersistedOperation, signedPayload: string): Promise<BroadcastPreflightResult>;
  broadcast(operation: PersistedOperation, signedPayload: string): Promise<void>;
} {
  const transport = http(cfg.rpcUrl, { retryCount: 0 });
  const publicClient = createConfirmationClient(cfg.rpcUrl, transport);
  const confirmationClient = createConfirmationClient(cfg.confirmationRpcUrl);
  const account = privateKeyToAccount(cfg.treasuryPrivateKey);
  const walletClient = createWalletClient({ account, chain: sepolia, transport });

  const treasury = createTreasurySender({
    token: cfg.token,
    walletClient: {
      account,
      async signTransfer(args) {
        await initialize();
        await validateSepolia(publicClient, args.address);
        const simulation = await publicClient.simulateContract({ ...args, account });
        if (!simulation.result) throw new BridgeError("TREASURY_TRANSFER_REJECTED", "O contrato recusou a transferência da tesouraria.", 409);
        const request = await walletClient.prepareTransactionRequest({
          to: args.address,
          data: encodeFunctionData(args),
          type: "eip1559",
        });
        const signedPayload = await account.signTransaction({ ...request, chainId: sepolia.id });
        return { txHash: keccak256(signedPayload), signedPayload };
      },
    },
  });

  const bundlerClient = createBundlerClient({
    client: publicClient,
    chain: sepolia,
    transport: http(pimlicoBundlerUrl(cfg.pimlicoApiKey), { retryCount: 0 }),
  });
  const userOperations = createUserOperationReader({
    // A bundler receipt is only a locator, never settlement evidence. The viem
    // action formats unrelated gas/log fields first and can lose a valid hash.
    getUserOperationReceipt: ({ hash }) => bundlerClient.request({ method: "eth_getUserOperationReceipt", params: [hash] }),
  });

  let validation: Promise<void> | undefined;
  function initialize() {
    validation ??= (async () => {
      let chains: number[];
      try {
        chains = await Promise.all([publicClient.getChainId(), confirmationClient.getChainId()]);
      } catch {
        throw new BridgeError("SEPOLIA_UNAVAILABLE", "Falha ao verificar as duas fontes Sepolia.", 503);
      }
      if (chains.some((chainId) => chainId !== sepolia.id)) {
        throw new BridgeError("INVALID_SEPOLIA_CONFIG", "As duas fontes RPC devem usar a rede Sepolia.", 503);
      }
    })().catch((error) => {
      validation = undefined;
      throw error;
    });
    return validation;
  }

  async function validateTokenContract(token: Hex): Promise<void> {
    let evidence;
    try {
      evidence = await Promise.all([
        readTokenEvidence(publicClient, token),
        readTokenEvidence(confirmationClient, token),
      ]);
    } catch {
      throw new BridgeError("SEPOLIA_UNAVAILABLE", "Falha ao verificar o contrato nas duas fontes Sepolia.", 503);
    }
    if (!evidence.every(validTokenEvidence) || evidence[0][1]!.toLowerCase() !== evidence[1][1]!.toLowerCase()) {
      throw new BridgeError("INVALID_SEPOLIA_CONFIG", "As duas fontes devem concordar sobre a rede Sepolia, o bytecode e as seis casas decimais do Mock USDC.", 503);
    }
  }

  return {
    publicClient: publicClient as ReceiptReader & PublicClient,
    confirmationClient: confirmationClient as ReceiptReader & PublicClient,
    treasury,
    userOperations,
    initialize,
    validateTokenContract,
    async preflightBroadcast(operation, signedPayload) {
      if (!validAddress(operation.token ?? undefined)) {
        throw new BridgeError("INDETERMINATE_TOKEN", "Token da operação indeterminado; requer reconciliação manual.", 409);
      }
      if (operation.direction === "mb_to_wallet") {
        await validateSepolia(publicClient, operation.token as Hex);
      } else {
        // Admission already corroborated the asset on both readers. AA dispatch
        // must not consume attempts on redundant RPC reads during an outage.
        JSON.parse(signedPayload);
        if (operation.tokenValidated !== true) {
          await validateTokenContract(operation.token as Hex);
          return { tokenValidated: true };
        }
      }
    },
    async broadcast(operation, signedPayload) {
      if (operation.direction === "mb_to_wallet") {
        const hash = await publicClient.sendRawTransaction({ serializedTransaction: signedPayload as Hex });
        if (hash.toLowerCase() !== operation.txHash?.toLowerCase()) throw new Error("O RPC retornou um hash diferente da transação assinada.");
      } else {
        const userOperation = JSON.parse(signedPayload) as RpcUserOperation<"0.6">;
        const hash = await bundlerClient.request({ method: "eth_sendUserOperation", params: [userOperation, ENTRY_POINT_V06] });
        if (hash.toLowerCase() !== operation.userOpHash?.toLowerCase()) throw new Error("O bundler retornou um hash diferente da UserOperation assinada.");
      }
    },
  };
}

type TokenContractReader = Pick<PublicClient, "getChainId" | "getCode" | "readContract">;

function readTokenEvidence(client: TokenContractReader, token: Hex) {
  return Promise.all([
    client.getChainId(),
    client.getCode({ address: token }),
    client.readContract({ address: token, abi: mockUsdcAbi, functionName: "decimals" }),
  ]);
}

function validTokenEvidence([chainId, code, decimals]: readonly [number, Hex | undefined, number]) {
  return chainId === sepolia.id && typeof code === "string"
    && /^0x(?:[0-9a-fA-F]{2})+$/.test(code) && decimals === MOCK_USDC_DECIMALS;
}

export async function validateSepolia(client: TokenContractReader, token: Hex): Promise<void> {
  try {
    if (validTokenEvidence(await readTokenEvidence(client, token))) return;
  } catch {
    throw new BridgeError("SEPOLIA_UNAVAILABLE", "Falha ao verificar a rede e o contrato Mock USDC.", 503);
  }
  throw new BridgeError("INVALID_SEPOLIA_CONFIG", "Verifique a rede Sepolia, o bytecode do Mock USDC e as seis casas decimais.", 503);
}
