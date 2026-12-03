import {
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
import { encodeTransferCall, mockUsdcAbi } from "./mock-usdc.ts";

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
  from: Hex;
  blockHash: Hex | null;
  blockNumber: bigint | null;
  blockTimestamp?: bigint | Hex | null;
  to: `0x${string}` | null;
  input: `0x${string}`;
  nonce: number;
  value: bigint;
  gas: bigint;
  transactionIndex: number | null;
  type: "legacy" | "eip2930" | "eip1559" | "eip4844" | "eip7702";
  typeHex?: Hex | null;
  chainId?: number;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  maxFeePerBlobGas?: bigint;
  blobVersionedHashes?: readonly Hex[];
  accessList?: readonly { address: Hex; storageKeys: readonly Hex[] }[];
  authorizationList?: readonly {
    address: Hex; chainId: number; nonce: number; r?: Hex; s?: Hex; v?: bigint; yParity?: number;
  }[];
  r: Hex;
  s: Hex;
  v?: bigint;
  yParity?: number;
}

export interface ReceiptReader {
  getChainId(): Promise<number>;
  getTransaction(args: { hash: `0x${string}` }): Promise<ReceiptTransaction>;
  getTransactionReceipt(args: { hash: Hex }): Promise<TransferReceipt>;
  getBlock(args: { blockTag: "safe" } | { blockNumber: bigint }): Promise<ReceiptBlock>;
}

export interface ReceiptBlock {
  number: bigint | null;
  hash: Hex | null;
  /** Optional header metadata corroborates provider-specific timestamp fields. */
  timestamp?: bigint;
}

export interface TransferReceipt {
  status: "success" | "reverted";
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  from: Hex;
  to?: Hex | null;
  contractAddress: Hex | null | undefined;
  transactionIndex: number;
  type?: ReceiptTransaction["type"] | null;
  gasUsed: bigint;
  cumulativeGasUsed: bigint;
  effectiveGasPrice: bigint;
  logsBloom: Hex;
  blobGasUsed?: bigint;
  blobGasPrice?: bigint;
  root?: Hex | null;
  blockTimestamp?: bigint | Hex | null;
  logs: readonly ReceiptLog[];
}

export interface ReceiptLog {
  blockHash: Hex;
  blockNumber: bigint;
  blockTimestamp?: bigint | null;
  logIndex: number;
  transactionHash: Hex;
  transactionIndex: number;
  removed?: boolean;
  address: Hex;
  topics: readonly Hex[];
  data: Hex;
}

type UserOperationSegment = {
  start: number;
  end: number;
  success: boolean;
};

const SIGNATURE_SCALAR = /^0x[0-9a-f]{1,64}$/i;

function isHash(value: unknown): value is Hex {
  return typeof value === "string" && HASH_32.test(value);
}

function isSignatureScalar(value: unknown): value is Hex {
  return typeof value === "string" && SIGNATURE_SCALAR.test(value);
}

function isHexBytes(value: unknown): value is Hex {
  return typeof value === "string" && HEX_BYTES.test(value);
}

function isMinedBlock(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n;
}

const transactionTypeHex = {
  legacy: "0x0", eip2930: "0x1", eip1559: "0x2", eip4844: "0x3", eip7702: "0x4",
} as const;

// Signed/required fields stay exact. Derived and inapplicable defaults are
// compared separately, after validating every supplied value for coherence.
const transactionFields = [
  "hash", "from", "to", "input", "blockHash", "blockNumber", "transactionIndex",
  "nonce", "value", "gas", "type",
] as const satisfies readonly (keyof ReceiptTransaction)[];
const authorizationFields = ["address", "chainId", "nonce", "yParity"] as const;
const receiptFields = [
  "status", "transactionHash", "blockHash", "blockNumber", "from", "to",
  "transactionIndex", "type", "gasUsed", "cumulativeGasUsed",
  "effectiveGasPrice", "logsBloom",
] as const satisfies readonly (keyof TransferReceipt)[];
const logFields = [
  "address", "topics", "data", "blockHash", "blockNumber", "transactionHash",
  "transactionIndex", "logIndex",
] as const satisfies readonly (keyof ReceiptLog)[];
const EMPTY_LIST: readonly never[] = [];
const feeFields = ["maxFeePerGas", "maxPriorityFeePerGas", "maxFeePerBlobGas"] as const;

function signatureParity(v: bigint): number | undefined {
  if (v === 0n || v === 27n) return 0;
  if (v === 1n || v === 28n) return 1;
  return undefined;
}

function legacyChainId(v: bigint): bigint {
  return v >= 35n ? (v - 35n) / 2n : 0n;
}

function optionalTimestamp(value: unknown): bigint | undefined | null {
  if (value === undefined || value === null) return undefined;
  // viem formats transaction/log timestamps, but preserves receipt timestamps
  // as raw RPC quantities. Both describe the same containing block.
  if (typeof value === "string" && /^0x[0-9a-f]+$/i.test(value)) return BigInt(value);
  return isMinedBlock(value) ? value : null;
}

function mergeTimestamp(timestamp: bigint | undefined | null, value: unknown): bigint | undefined | null {
  const other = optionalTimestamp(value);
  if (timestamp === null || other === null
    || (timestamp !== undefined && other !== undefined && timestamp !== other)) return null;
  return timestamp ?? other;
}

function sameRpcValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === "string" && typeof right === "string") return left.toLowerCase() === right.toLowerCase();
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => sameRpcValue(value, right[index]));
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) =>
    Object.hasOwn(right, key)
    && sameRpcValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

function sameSignatureScalar(left: unknown, right: unknown): boolean {
  return isSignatureScalar(left) && isSignatureScalar(right)
    && (left === right || BigInt(left) === BigInt(right));
}

function sameAuthorizations(
  left: ReceiptTransaction["authorizationList"],
  right: ReceiptTransaction["authorizationList"],
): boolean {
  if (left === undefined || right === undefined) return (left?.length ?? 0) === 0 && (right?.length ?? 0) === 0;
  return left.length === right.length && left.every((authorization, index) => {
    const other = right[index];
    return sameSignatureScalar(authorization.r, other.r) && sameSignatureScalar(authorization.s, other.s)
      && authorizationFields.every((field) => sameRpcValue(authorization[field], other[field]));
  });
}

/** Os tipos do client não validam respostas RPC em runtime. */
function coherentEvidence(receipt: TransferReceipt, transaction: ReceiptTransaction, expected: ExpectedTransfer): boolean {
  const hash = expected.txHash;
  if (!receipt || !transaction || !isHash(hash)
    || (receipt.status !== "success" && receipt.status !== "reverted")
    || !isHash(receipt.transactionHash) || !sameRpcValue(receipt.transactionHash, hash)
    || !isHash(transaction.hash) || !sameRpcValue(transaction.hash, hash)
    || !isHash(receipt.blockHash) || !isHash(transaction.blockHash)
    || !sameRpcValue(receipt.blockHash, transaction.blockHash)
    || !isMinedBlock(receipt.blockNumber) || transaction.blockNumber !== receipt.blockNumber
    || typeof transaction.from !== "string" || !isAddress(transaction.from, { strict: false })
    || (transaction.to !== null && (typeof transaction.to !== "string" || !isAddress(transaction.to, { strict: false })))
    || !isHexBytes(transaction.input)
    || !Number.isSafeInteger(transaction.nonce) || transaction.nonce < 0
    || !isMinedBlock(transaction.value) || !isMinedBlock(transaction.gas) || transaction.gas === 0n
    || typeof transaction.transactionIndex !== "number" || !Number.isSafeInteger(transaction.transactionIndex) || transaction.transactionIndex < 0
    || !Object.hasOwn(transactionTypeHex, transaction.type)
    || (transaction.typeHex != null && (typeof transaction.typeHex !== "string"
      || !/^0x[0-9a-f]+$/i.test(transaction.typeHex)
      || BigInt(transaction.typeHex) !== BigInt(transactionTypeHex[transaction.type])))
    || (transaction.chainId !== undefined && (!Number.isSafeInteger(transaction.chainId) || transaction.chainId < 0))
    || (transaction.type !== "legacy" && transaction.chainId !== expected.chainId)
    || !isSignatureScalar(transaction.r) || !isSignatureScalar(transaction.s)
    || (transaction.v !== undefined && !isMinedBlock(transaction.v))
    || (transaction.type === "legacy" && (transaction.v === undefined
      || (transaction.v !== 27n && transaction.v !== 28n && transaction.v < 35n)
      || (transaction.v >= 35n && legacyChainId(transaction.v) !== BigInt(expected.chainId))
      || (transaction.chainId !== undefined && BigInt(transaction.chainId) !== legacyChainId(transaction.v))
      || (transaction.yParity !== undefined && transaction.yParity !== (transaction.v >= 35n
        ? Number((transaction.v - 35n) % 2n) : signatureParity(transaction.v)))))
    || (transaction.type !== "legacy" && ((transaction.yParity !== 0 && transaction.yParity !== 1)
      || (transaction.v !== undefined && signatureParity(transaction.v) !== transaction.yParity)))
    || !Array.isArray(receipt.logs)) return false;
  for (const field of ["gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "maxFeePerBlobGas"] as const) {
    if (transaction[field] !== undefined && !isMinedBlock(transaction[field])) return false;
  }
  if (transaction.type === "legacy" || transaction.type === "eip2930") {
    if (transaction.gasPrice === undefined) return false;
  } else if (transaction.maxFeePerGas === undefined || transaction.maxPriorityFeePerGas === undefined) return false;
  if ((transaction.type === "legacy" || transaction.type === "eip2930")
    && ((transaction.maxFeePerGas ?? 0n) !== 0n || (transaction.maxPriorityFeePerGas ?? 0n) !== 0n)) return false;
  if (transaction.type !== "legacy" && !Array.isArray(transaction.accessList)) return false;
  if (transaction.accessList !== undefined && (!Array.isArray(transaction.accessList)
    || !transaction.accessList.every((item) => item && isAddress(item.address, { strict: false })
      && Array.isArray(item.storageKeys) && item.storageKeys.every(isHash)))) return false;
  if (transaction.type === "legacy" && transaction.accessList?.length) return false;
  if (transaction.blobVersionedHashes !== undefined && (!Array.isArray(transaction.blobVersionedHashes)
    || !transaction.blobVersionedHashes.every(isHash))) return false;
  if (transaction.type === "eip4844" && (transaction.maxFeePerBlobGas === undefined
    || !transaction.blobVersionedHashes?.length)) return false;
  if (transaction.type !== "eip4844" && ((transaction.maxFeePerBlobGas ?? 0n) !== 0n
    || (transaction.blobVersionedHashes?.length ?? 0) !== 0)) return false;
  if (transaction.authorizationList !== undefined && (!Array.isArray(transaction.authorizationList)
    || !transaction.authorizationList.every((item) => item && isAddress(item.address, { strict: false })
      && Number.isSafeInteger(item.chainId) && item.chainId >= 0
      && Number.isSafeInteger(item.nonce) && item.nonce >= 0
      && isSignatureScalar(item.r) && isSignatureScalar(item.s) && (item.yParity === 0 || item.yParity === 1)
      && (item.v === undefined || (isMinedBlock(item.v) && signatureParity(item.v) === item.yParity))))) return false;
  if (transaction.type === "eip7702" && !transaction.authorizationList?.length) return false;
  if (transaction.type !== "eip7702" && transaction.authorizationList?.length) return false;
  if (typeof receipt.from !== "string" || !isAddress(receipt.from, { strict: false })
    || !sameRpcValue(receipt.from, transaction.from)
    || (receipt.to !== undefined && !sameRpcValue(receipt.to, transaction.to))
    || receipt.transactionIndex !== transaction.transactionIndex
    || (receipt.type !== undefined && receipt.type !== transaction.type)
    || !isMinedBlock(receipt.gasUsed) || receipt.gasUsed === 0n || receipt.gasUsed > transaction.gas
    || !isMinedBlock(receipt.cumulativeGasUsed) || receipt.cumulativeGasUsed < receipt.gasUsed
    || (receipt.transactionIndex === 0 && receipt.cumulativeGasUsed !== receipt.gasUsed)
    || !isMinedBlock(receipt.effectiveGasPrice)
    || (transaction.gasPrice !== undefined && receipt.effectiveGasPrice !== transaction.gasPrice)
    || (transaction.type !== "legacy" && transaction.type !== "eip2930"
      && transaction.maxFeePerGas !== undefined && receipt.effectiveGasPrice > transaction.maxFeePerGas)
    || typeof receipt.logsBloom !== "string" || !/^0x[0-9a-f]{512}$/i.test(receipt.logsBloom)) return false;
  if (receipt.contractAddress != null && (typeof receipt.contractAddress !== "string"
    || !isAddress(receipt.contractAddress, { strict: false }) || transaction.to !== null || receipt.status === "reverted")) return false;
  if (receipt.root != null) return false;
  for (const field of ["blobGasUsed", "blobGasPrice"] as const) {
    if (receipt[field] !== undefined && !isMinedBlock(receipt[field])) return false;
    if (transaction.type !== "eip4844" && (receipt[field] ?? 0n) !== 0n) return false;
  }
  if (transaction.type === "eip4844" && (receipt.blobGasUsed === undefined || receipt.blobGasPrice === undefined
    || receipt.blobGasUsed !== BigInt(transaction.blobVersionedHashes!.length) * 131_072n
    || receipt.blobGasPrice > transaction.maxFeePerBlobGas!)) return false;
  if (receipt.status === "reverted" && receipt.logs.length !== 0) return false;

  return receipt.logs.every((log, index, logs) => log !== null && typeof log === "object"
    && isHash(log.blockHash) && log.blockHash.toLowerCase() === receipt.blockHash.toLowerCase()
    && log.blockNumber === receipt.blockNumber
    && isHash(log.transactionHash) && log.transactionHash.toLowerCase() === hash.toLowerCase()
    && log.transactionIndex === transaction.transactionIndex
    // Receipt inclusion implies an unremoved log; subscriptions may supply false.
    && (log.removed === undefined || log.removed === false)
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

/**
 * Every operation in canonical handleOps calldata must have exactly one matching,
 * ordered EntryPoint event. Otherwise a missing boundary could attribute another
 * operation's transfer (or failure) to the target.
 */
function userOperationSegment(
  transaction: ReceiptTransaction,
  logs: readonly ReceiptLog[],
  expected: ExpectedTransfer,
): UserOperationSegment | null {
  const binding = expected.userOperation!;
  if (transaction.to === null || !isAddressEqual(transaction.to, binding.entryPoint)
    || !isAddressEqual(binding.sender, expected.from) || !isHash(binding.hash)) return null;
  try {
    const decoded = decodeFunctionData({ abi: entryPoint06Abi, data: transaction.input });
    if (decoded.functionName !== "handleOps" || decoded.args[0].length === 0) return null;
    const canonical = encodeFunctionData({ abi: entryPoint06Abi, functionName: "handleOps", args: decoded.args });
    if (!sameRpcValue(canonical, transaction.input)) return null;
    const operations = decoded.args[0];
    let segmentStart: number | null = null;
    let operationIndex = 0;
    let match: UserOperationSegment | null = null;
    for (let index = 0; index < logs.length; index += 1) {
      const log = logs[index];
      if (!isAddressEqual(log.address, binding.entryPoint)) continue;
      const topic = log.topics[0]?.toLowerCase();
      if (topic === beforeExecutionTopic) {
        if (segmentStart !== null || log.topics.length !== 1 || log.data !== "0x") return null;
        segmentStart = index + 1;
      } else if (topic === userOperationEventTopic) {
        if (segmentStart === null || operationIndex >= operations.length) return null;
        const operation = operations[operationIndex];
        const event = decodeUserOperationEvent(log);
        const paymasterData = operation.paymasterAndData;
        if (paymasterData !== "0x" && paymasterData.length < 42) return null;
        const paymaster = paymasterData === "0x" ? "0x0000000000000000000000000000000000000000" : paymasterData.slice(0, 42) as Hex;
        const hash = getUserOperationHash({
          chainId: expected.chainId, entryPointAddress: binding.entryPoint,
          entryPointVersion: "0.6", userOperation: operation,
        });
        if (!sameRpcValue(hash, event.userOpHash) || !isAddressEqual(operation.sender, event.sender)
          || operation.nonce !== event.nonce || !isAddressEqual(paymaster, event.paymaster)) return null;
        // Without a paymaster, a reverted execution cannot retain external logs.
        // Validate every operation, not only the one whose outcome is requested.
        if (!event.success && paymasterData === "0x") {
          for (let execution = segmentStart; execution < index; execution += 1) {
            if (!isAddressEqual(logs[execution].address, binding.entryPoint)) return null;
          }
        }
        if (sameRpcValue(hash, binding.hash) && isAddressEqual(operation.sender, binding.sender)) {
          if (match) return null;
          match = { start: segmentStart, end: index, success: event.success };
        }
        segmentStart = index + 1;
        operationIndex += 1;
      }
    }
    return operationIndex === operations.length ? match : null;
  } catch {
    return null;
  }
}

interface FinalityEvidence {
  transaction: ReceiptTransaction;
  receipt: TransferReceipt;
  safe: ReceiptBlock;
  safeCanonical: ReceiptBlock;
  canonical: ReceiptBlock;
  timestamp: bigint | undefined;
}

async function readEvidence(client: ReceiptReader, expected: ExpectedTransfer): Promise<FinalityEvidence | null> {
  const [transaction, receipt, safe] = await Promise.all([
    client.getTransaction({ hash: expected.txHash }),
    client.getTransactionReceipt({ hash: expected.txHash }),
    client.getBlock({ blockTag: "safe" }),
  ]);
  // Only absence may inherit the complete matched transaction. Supplied null
  // remains evidence and must conflict with a non-null transfer recipient.
  const completeReceipt = receipt && (receipt.to === undefined || receipt.type === undefined) ? {
    ...receipt,
    to: receipt.to === undefined ? transaction?.to : receipt.to,
    type: receipt.type === undefined ? transaction?.type : receipt.type,
  } : receipt;
  if (!coherentEvidence(receipt, transaction, expected)
    || !safe || !isMinedBlock(safe.number) || !isHash(safe.hash)
    || receipt.blockNumber > safe.number) return null;
  const canonical = await client.getBlock({ blockNumber: receipt.blockNumber });
  const safeCanonical = receipt.blockNumber === safe.number
    ? canonical : await client.getBlock({ blockNumber: safe.number });
  if (!canonical || canonical.number !== receipt.blockNumber || !sameRpcValue(canonical.hash, receipt.blockHash)
    || !safeCanonical || safeCanonical.number !== safe.number || !sameRpcValue(safeCanonical.hash, safe.hash)) return null;
  let timestamp = mergeTimestamp(optionalTimestamp(canonical.timestamp), transaction.blockTimestamp);
  timestamp = mergeTimestamp(timestamp, receipt.blockTimestamp);
  for (const log of receipt.logs) timestamp = mergeTimestamp(timestamp, log.blockTimestamp);
  if (timestamp === null || mergeTimestamp(optionalTimestamp(safeCanonical.timestamp), safe.timestamp) === null) return null;
  return { transaction, receipt: completeReceipt, safe, safeCanonical, canonical, timestamp };
}

function sameEvidence(left: FinalityEvidence, right: FinalityEvidence): boolean {
  if (left.canonical.number !== right.canonical.number || !sameRpcValue(left.canonical.hash, right.canonical.hash)
    || left.timestamp !== right.timestamp
    || !sameSignatureScalar(left.transaction.r, right.transaction.r)
    || !sameSignatureScalar(left.transaction.s, right.transaction.s)
    || !sameAuthorizations(left.transaction.authorizationList, right.transaction.authorizationList)
    || (left.transaction.type === "legacy" ? left.transaction.v !== right.transaction.v
      : left.transaction.yParity !== right.transaction.yParity)
    || !transactionFields.every((field) => sameRpcValue(left.transaction[field], right.transaction[field]))
    || !feeFields.every((field) => (left.transaction[field] ?? 0n) === (right.transaction[field] ?? 0n))
    || !sameRpcValue(left.transaction.accessList ?? EMPTY_LIST, right.transaction.accessList ?? EMPTY_LIST)
    || !sameRpcValue(left.transaction.blobVersionedHashes ?? EMPTY_LIST, right.transaction.blobVersionedHashes ?? EMPTY_LIST)
    || !receiptFields.every((field) => sameRpcValue(left.receipt[field], right.receipt[field]))
    || !sameRpcValue(left.receipt.contractAddress ?? null, right.receipt.contractAddress ?? null)
    || !sameRpcValue(left.receipt.root ?? null, right.receipt.root ?? null)
    || (left.receipt.blobGasUsed ?? 0n) !== (right.receipt.blobGasUsed ?? 0n)
    || (left.receipt.blobGasPrice ?? 0n) !== (right.receipt.blobGasPrice ?? 0n)
    || left.receipt.logs.length !== right.receipt.logs.length) return false;
  return left.receipt.logs.every((log, index) =>
    logFields.every((field) => sameRpcValue(log[field], right.receipt.logs[index][field])));
}

async function commonSafeCheckpoint(
  readers: readonly [ReceiptReader, ReceiptReader], left: FinalityEvidence, right: FinalityEvidence,
): Promise<boolean> {
  const number = left.safe.number! < right.safe.number! ? left.safe.number! : right.safe.number!;
  const atCheckpoint = (reader: ReceiptReader, evidence: FinalityEvidence) =>
    number === evidence.receipt.blockNumber ? evidence.canonical
      : number === evidence.safe.number ? evidence.safeCanonical : reader.getBlock({ blockNumber: number });
  const [a, b] = await Promise.all([atCheckpoint(readers[0], left), atCheckpoint(readers[1], right)]);
  return !!a && !!b && a.number === number && b.number === number
    && isHash(a.hash) && isHash(b.hash) && sameRpcValue(a.hash, b.hash)
    && mergeTimestamp(optionalTimestamp(a.timestamp), b.timestamp) !== null;
}

/**
 * Two separately configured RPC sources must agree on the complete transaction,
 * receipt, ordered logs and canonical inclusion below a common safe checkpoint.
 * Attributable failure is not terminal before safe. Unavailable or conflicting
 * evidence remains pending and must retain the reservation.
 */
export async function verifyTransfer(
  readers: readonly [ReceiptReader, ReceiptReader],
  expected: ExpectedTransfer,
): Promise<VerificationResult> {
  if (!Array.isArray(readers) || readers.length !== 2 || readers[0] === readers[1]) return { status: "pending" };
  let evidence: FinalityEvidence;
  try {
    const chains = await Promise.all([readers[0].getChainId(), readers[1].getChainId()]);
    if (chains[0] !== expected.chainId || chains[1] !== expected.chainId) return { status: "pending" };
    const [left, right] = await Promise.all([
      readEvidence(readers[0], expected), readEvidence(readers[1], expected),
    ]);
    if (!left || !right || !sameEvidence(left, right)
      || !await commonSafeCheckpoint(readers, left, right)) return { status: "pending" };
    evidence = left;
  } catch {
    // An RPC error, missing receipt or malformed response cannot release funds.
    return { status: "pending" };
  }
  const { receipt, transaction } = evidence;
  if (!canonicalEvents(receipt.logs, expected)) return { status: "pending" };
  if (!expected.userOperation && (transaction.to === null
    || !isAddressEqual(transaction.from, expected.from) || !isAddressEqual(transaction.to, expected.token)
    || transaction.value !== 0n || !sameRpcValue(transaction.input, encodeTransferCall(expected.to, expected.units)))) {
    return { status: "pending" };
  }

  if (receipt.status === "reverted") {
    // Sem o evento alvo, um hash de bundle indicado pelo bundler não prova qual UserOperation falhou.
    if (expected.userOperation) return { status: "pending" };
    return { status: "failed", reason: "Transação revertida na rede.", failureEvidence: "transaction" };
  }

  let start = 0;
  let end = receipt.logs.length;
  if (expected.userOperation) {
    const segment = userOperationSegment(transaction, receipt.logs, expected);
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
  for (let index = start; index < end; index += 1) {
    const log = receipt.logs[index];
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
