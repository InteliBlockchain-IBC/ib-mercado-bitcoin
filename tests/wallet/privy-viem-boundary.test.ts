import { test, expect, vi } from "vitest";
import { toViemAccount } from "@privy-io/react-auth";
import type { ConnectedWallet } from "@privy-io/react-auth";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { createPublicClient, custom, encodeAbiParameters, recoverAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { toCoinbaseSmartAccount } from "viem/account-abstraction";
import { sepolia } from "viem/chains";
import { COINBASE_SMART_ACCOUNT_VERSION } from "../../src/lib/chain/index.ts";

const smartAddress = `0x${"23".repeat(20)}` as const;
const hash = `0x${"cd".repeat(32)}` as const;

// Literal EntryPoint v0.6 oracle, derived with manually packed ABI words + Keccak,
// independently of viem's getUserOperationHash/signUserOperation/ABI encoder.
// inner hash: 0x5cd3ad4980e97de7ed59eeadfd715d4cbd3f1b3edfc872b4156616e46007cd21
// outer: keccak256(abi.encode(inner, 0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789, 11155111)).
const expectedUserOpHash = "0x43428b5d742da5d514b9d4f5112753010e12bbc70fcf309d31059a2f9cd9a7a1" as const;
const userOperation = {
  sender: smartAddress,
  nonce: 7n,
  initCode: "0x123456",
  callData: "0xdeadbeef010203",
  callGasLimit: 123456n,
  verificationGasLimit: 456789n,
  preVerificationGas: 21000n,
  maxFeePerGas: 1000000001n,
  maxPriorityFeePerGas: 100000001n,
  paymasterAndData: "0x",
  signature: "0x",
  chainId: 11155111,
} as const;

test("real Privy toViemAccount preserves raw signing and composes with viem ERC4337", async () => {
  const noNetwork = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Synthetic SDK boundary forbids external network"));
  const owner = privateKeyToAccount(generatePrivateKey());
  const calls: { method: string; params: readonly unknown[] }[] = [];
  const wallet = {
    address: owner.address,
    walletClientType: "privy",
    getEthereumProvider: async () => ({
      request: async ({ method, params }: { method: string; params: readonly unknown[] }) => {
        calls.push({ method, params });
        if (method !== "secp256k1_sign" || (params[0] !== hash && params[0] !== expectedUserOpHash)) {
          throw new Error("Unexpected synthetic wallet RPC/hash");
        }
        return owner.sign({ hash: params[0] });
      },
    }),
  } as unknown as ConnectedWallet;
  const privyOwner = await toViemAccount({ wallet });
  expect(privyOwner.address).toBe(owner.address);
  const signature = await privyOwner.sign!({ hash });
  expect(await recoverAddress({ hash, signature })).toBe(owner.address);
  expect(calls).toEqual([{ method: "secp256k1_sign", params: [hash] }]);
  const client = createPublicClient({ chain: sepolia, transport: custom({
    request: async ({ method }: { method: string }) => {
      if (method !== "eth_call") throw new Error(`Unexpected synthetic chain RPC: ${method}`);
      return encodeAbiParameters([{ type: "address" }], [smartAddress]);
    },
  }) });
  const account = await toCoinbaseSmartAccount({ client, owners: [privyOwner], version: COINBASE_SMART_ACCOUNT_VERSION });
  expect(account.address.toLowerCase()).toBe(smartAddress);
  expect(account.address.toLowerCase()).not.toBe(owner.address.toLowerCase());
  const wrapped = await account.signUserOperation(userOperation);
  expect(calls).toEqual([
    { method: "secp256k1_sign", params: [hash] },
    { method: "secp256k1_sign", params: [expectedUserOpHash] },
  ]);
  // Decode Coinbase's abi.encode((uint8 ownerIndex, bytes signatureData)) without
  // viem's wrapper/ABI decoder, then recover via Noble rather than the SDK account.
  const encoded = Buffer.from(wrapped.slice(2), "hex");
  expect(encoded.length).toBe(224);
  expect(BigInt(`0x${encoded.subarray(0, 32).toString("hex")}`)).toBe(32n);
  expect(BigInt(`0x${encoded.subarray(32, 64).toString("hex")}`)).toBe(0n);
  expect(BigInt(`0x${encoded.subarray(64, 96).toString("hex")}`)).toBe(64n);
  expect(BigInt(`0x${encoded.subarray(96, 128).toString("hex")}`)).toBe(65n);
  const signatureData = encoded.subarray(128, 193);
  expect([27, 28]).toContain(signatureData[64]);
  expect(encoded.subarray(193)).toEqual(Buffer.alloc(31));
  const recoveredKey = secp256k1.Signature.fromCompact(signatureData.subarray(0, 64))
    .addRecoveryBit(signatureData[64] - 27)
    .recoverPublicKey(Buffer.from(expectedUserOpHash.slice(2), "hex"))
    .toRawBytes(false);
  const recoveredOwner = `0x${Buffer.from(keccak_256(recoveredKey.subarray(1))).subarray(-20).toString("hex")}`;
  expect(recoveredOwner).toBe(owner.address.toLowerCase());
  expect(noNetwork).not.toHaveBeenCalled();
});

test("real Privy converter refuses unprefixed signing by an external wallet", async () => {
  const request = vi.fn();
  const wallet = {
    address: smartAddress,
    walletClientType: "metamask",
    getEthereumProvider: async () => ({ request }),
  } as unknown as ConnectedWallet;
  const account = await toViemAccount({ wallet });
  await expect(account.sign!({ hash })).rejects.toMatchObject({ code: "unsupported_wallet_type" });
  expect(request).not.toHaveBeenCalled();
});
