import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeEventLog,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  isAddress,
  isAddressEqual,
  parseAbi,
} from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import { mockUsdcAbi } from "./mock-usdc.ts";

type Hex = `0x${string}`;

export interface UserOperationBinding {
  hash: Hex;
  sender: Hex;
  entryPoint: Hex;
}

const userOperationEventAbi = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
]);
const beforeExecutionAbi = parseAbi(["event BeforeExecution()"]);
const beforeExecutionTopic = encodeEventTopics({
  abi: beforeExecutionAbi,
  eventName: "BeforeExecution",
})[0].toLowerCase();
const userOperationEventTopic = encodeEventTopics({
  abi: userOperationEventAbi,
  eventName: "UserOperationEvent",
})[0].toLowerCase();
const transferTopic = encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer" })[0].toLowerCase();
const HASH_32 = /^0x[0-9a-f]{64}$/i;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/i;
const MAX_EVM_LOG_TOPICS = 4;

export interface ExpectedTransfer {
  txHash: `0x${string}`;
  token: `0x${string}`;
  from: `0x${string}`;
  to: `0x${string}`;
  units: bigint;
  chainId: number;
  /** Vínculo ERC-4337 exigido para transferências executadas por uma UserOperation. */
  userOperation?: UserOperationBinding;
}

export type VerificationResult =
  | { status: "confirmed"; blockNumber: bigint }
  | { status: "failed"; reason: string; failureEvidence: "transaction" | "user_operation" }
  | { status: "pending" };

export interface ReceiptTransaction {
  hash: Hex;
  blockHash: Hex | null;
  blockNumber: bigint | null;
  to: `0x${string}` | null;
  input: `0x${string}`;
}

export interface ReceiptReader {
  getChainId(): Promise<number>;
  getTransaction(args: { hash: `0x${string}` }): Promise<ReceiptTransaction>;
  getTransactionReceipt(args: { hash: `0x${string}` }): Promise<{
    status: "success" | "reverted";
    transactionHash: Hex;
    blockHash: Hex;
    blockNumber: bigint;
    logs: readonly ReceiptLog[];
  }>;
}

type ReceiptLog = {
  blockHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  transactionHash: Hex;
  removed: boolean;
  address: Hex;
  topics: readonly Hex[];
  data: Hex;
};

type UserOperationSegment = {
  start: number;
  end: number;
  success: boolean;
};

function isHash(value: unknown): value is Hex {
  return typeof value === "string" && HASH_32.test(value);
}

function isHexBytes(value: unknown): value is Hex {
  return typeof value === "string" && HEX_BYTES.test(value);
}

function isMinedBlock(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n;
}

/** Os tipos do client não validam respostas RPC em runtime. */
function coherentEvidence(receipt: Receipt, transaction: ReceiptTransaction, hash: Hex): boolean {
  if (!receipt || !transaction || !isHash(hash)
    || (receipt.status !== "success" && receipt.status !== "reverted")
    || !isHash(receipt.transactionHash) || receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
    || !isHash(transaction.hash) || transaction.hash.toLowerCase() !== hash.toLowerCase()
    || !isHash(receipt.blockHash) || !isHash(transaction.blockHash)
    || receipt.blockHash.toLowerCase() !== transaction.blockHash.toLowerCase()
    || !isMinedBlock(receipt.blockNumber) || transaction.blockNumber !== receipt.blockNumber
    || (transaction.to !== null && (typeof transaction.to !== "string" || !isAddress(transaction.to, { strict: false })))
    || !isHexBytes(transaction.input) || !Array.isArray(receipt.logs)) return false;
  if (receipt.status === "reverted" && receipt.logs.length !== 0) return false;

  return receipt.logs.every((log, index, logs) => log !== null && typeof log === "object"
    && isHash(log.blockHash) && log.blockHash.toLowerCase() === receipt.blockHash.toLowerCase()
    && log.blockNumber === receipt.blockNumber
    && isHash(log.transactionHash) && log.transactionHash.toLowerCase() === hash.toLowerCase()
    && log.removed === false
    && Number.isSafeInteger(log.logIndex) && log.logIndex >= 0
    && (index === 0 || log.logIndex === logs[index - 1].logIndex + 1)
    && typeof log.address === "string" && isAddress(log.address, { strict: false })
    && Array.isArray(log.topics) && log.topics.length <= MAX_EVM_LOG_TOPICS
    && log.topics.every(isHash) && isHexBytes(log.data));
}

function sameTopics(left: readonly Hex[], right: readonly (Hex | Hex[] | null)[]): boolean {
  return left.length === right.length
    && left.every((topic, index) => typeof right[index] === "string" && topic.toLowerCase() === (right[index] as string).toLowerCase());
}

function decodeUserOperationEvent(log: ReceiptLog) {
  const { args } = decodeEventLog({
    abi: userOperationEventAbi, eventName: "UserOperationEvent",
    topics: [...log.topics] as [Hex, ...Hex[]], data: log.data, strict: true,
  });
  const topics = encodeEventTopics({ abi: userOperationEventAbi, eventName: "UserOperationEvent", args });
  const data = encodeAbiParameters(
    [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
    [args.nonce, args.success, args.actualGasCost, args.actualGasUsed],
  );
  if (!sameTopics(log.topics, topics) || data.toLowerCase() !== log.data.toLowerCase()) throw new Error("Evento AA não canônico.");
  return args;
}

function decodeTransfer(log: ReceiptLog) {
  const { args } = decodeEventLog({
    abi: mockUsdcAbi, eventName: "Transfer",
    topics: [...log.topics] as [Hex, ...Hex[]], data: log.data, strict: true,
  });
  const topics = encodeEventTopics({ abi: mockUsdcAbi, eventName: "Transfer", args });
  const data = encodeAbiParameters([{ type: "uint256" }], [args.value]);
  if (!sameTopics(log.topics, topics) || data.toLowerCase() !== log.data.toLowerCase()) throw new Error("Transfer não canônico.");
  return args;
}

function canonicalEvents(logs: readonly ReceiptLog[], expected: ExpectedTransfer): boolean {
  try {
    for (const log of logs) {
      const topic = log.topics[0]?.toLowerCase();
      if (isAddressEqual(log.address, expected.token) && topic === transferTopic) decodeTransfer(log);
      if (!expected.userOperation || !isAddressEqual(log.address, expected.userOperation.entryPoint)) continue;
      if (topic === beforeExecutionTopic && (log.topics.length !== 1 || log.data !== "0x")) return false;
      if (topic === userOperationEventTopic) decodeUserOperationEvent(log);
    }
    return true;
  } catch {
    return false;
  }
}

function containsExpectedUserOperation(transaction: ReceiptTransaction, expected: ExpectedTransfer): boolean {
  const binding = expected.userOperation!;
  if (transaction.to === null || !isAddressEqual(transaction.to, binding.entryPoint)) return false;
  try {
    const decoded = decodeFunctionData({ abi: entryPoint06Abi, data: transaction.input });
    if (decoded.functionName !== "handleOps") return false;
    const canonical = encodeFunctionData({ abi: entryPoint06Abi, functionName: "handleOps", args: decoded.args });
    if (canonical.toLowerCase() !== transaction.input.toLowerCase()) return false;
    return decoded.args[0].some((operation) => isAddressEqual(operation.sender, binding.sender)
      && getUserOperationHash({
        chainId: expected.chainId, entryPointAddress: binding.entryPoint,
        entryPointVersion: "0.6", userOperation: operation,
      }).toLowerCase() === binding.hash.toLowerCase());
  } catch {
    return false;
  }
}


/**
 * No EntryPoint v0.6, `BeforeExecution` encerra a validação do bundle. Os logs
 * de cada operação ficam depois desse marcador (ou do UserOperationEvent
 * anterior) e antes do seu próprio UserOperationEvent.
 */
function userOperationSegment(
  logs: readonly ReceiptLog[],
  expected: UserOperationBinding,
): UserOperationSegment | null {
  let segmentStart: number | null = null;
  let match: UserOperationSegment | null = null;

  for (const [index, log] of logs.entries()) {
    if (!isAddressEqual(log.address, expected.entryPoint)) continue;
    const topic = log.topics[0]?.toLowerCase();

    if (topic === beforeExecutionTopic) {
      if (log.topics.length !== 1 || log.data !== "0x") return null;
      // handleOps can abrir a fase de execução uma única vez por receipt.
      if (segmentStart !== null || match) return null;
      segmentStart = index + 1;
      continue;
    }

    if (topic !== userOperationEventTopic) continue;
    if (segmentStart === null) return null;

    let args: {
      userOpHash: Hex;
      sender: Hex;
      success: boolean;
    };
    try {
      args = decodeUserOperationEvent(log);
    } catch {
      // Um marcador reconhecível mas malformado não pode colapsar dois segmentos.
      return null;
    }

    const isTarget = args.userOpHash.toLowerCase() === expected.hash.toLowerCase()
      && isAddressEqual(args.sender, expected.sender);
    if (isTarget) {
      // Um receipt canônico não contém duas execuções da mesma UserOperation.
      if (match) return null;
      match = { start: segmentStart, end: index, success: args.success };
    }
    segmentStart = index + 1;
  }

  return match;
}

type Receipt = Awaited<ReturnType<ReceiptReader["getTransactionReceipt"]>>;

function isReceiptNotFound(error: unknown): boolean {
  if (error instanceof TransactionReceiptNotFoundError) return true;
  // Cópias duplicadas do viem (bundles distintos) podem quebrar instanceof.
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "TransactionReceiptNotFoundError"
  );
}

function isTransactionNotFound(error: unknown): boolean {
  if (error instanceof TransactionNotFoundError) return true;
  // Cópias duplicadas do viem (bundles distintos) podem quebrar instanceof.
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "TransactionNotFoundError"
  );
}

/**
 * Verifica independentemente, no servidor, que `txHash` foi minerada com sucesso
 * na rede esperada e emitiu um `Transfer` do token correto com origem, destino e
 * valor exatos. Quando há vínculo ERC-4337, também exige uma chamada direta a
 * `handleOps` no EntryPoint, o UserOperationEvent correspondente e limita o
 * Transfer ao segmento de logs daquela operação. Evidência insuficiente devolve
 * `pending`; erros de RPC são relançados para o ledger.
 */
export async function verifyTransfer(
  client: ReceiptReader,
  expected: ExpectedTransfer,
): Promise<VerificationResult> {
  const chainId = await client.getChainId();
  // Rede divergente não prova falha da operação: mantém a reserva e a observação.
  if (chainId !== expected.chainId) return { status: "pending" };

  let receipt: Receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash: expected.txHash });
  } catch (error) {
    if (isReceiptNotFound(error)) return { status: "pending" };
    throw error;
  }
  let transaction: ReceiptTransaction;
  try {
    transaction = await client.getTransaction({ hash: expected.txHash });
  } catch (error) {
    if (isTransactionNotFound(error)) return { status: "pending" };
    throw error;
  }
  if (!coherentEvidence(receipt, transaction, expected.txHash)
    || !canonicalEvents(receipt.logs, expected)) return { status: "pending" };

  if (receipt.status === "reverted") {
    // Sem o evento alvo, um hash de bundle indicado pelo bundler não prova qual UserOperation falhou.
    if (expected.userOperation) return { status: "pending" };
    return { status: "failed", reason: "Transação revertida na rede.", failureEvidence: "transaction" };
  }

  // handleAggregatedOps e calldata não canônico não reutilizam a segmentação v0.6.
  if (expected.userOperation && !containsExpectedUserOperation(transaction, expected)) return { status: "pending" };

  let start = 0;
  let end = receipt.logs.length;
  if (expected.userOperation) {
    const segment = userOperationSegment(receipt.logs, expected.userOperation);
    if (!segment) return { status: "pending" };
    if (!segment.success) {
      return {
        status: "failed",
        reason: "UserOperation revertida pelo EntryPoint.",
        failureEvidence: "user_operation",
      };
    }
    ({ start, end } = segment);
  }

  let matchingTransfers = 0;
  for (const log of receipt.logs.slice(start, end)) {
    if (!isAddressEqual(log.address, expected.token)) continue;
    let args: { from: `0x${string}`; to: `0x${string}`; value: bigint };
    try {
      args = decodeTransfer(log);
    } catch {
      continue; // log do token que não é Transfer
    }
    if (
      isAddressEqual(args.from, expected.from) &&
      isAddressEqual(args.to, expected.to) &&
      args.value === expected.units
    ) {
      matchingTransfers += 1;
    }
  }

  if (matchingTransfers === 1) {
    return { status: "confirmed", blockNumber: receipt.blockNumber };
  }

  // Zero ou múltiplos Transfers exatos são evidência insuficiente, não falha terminal.
  return { status: "pending" };
}
