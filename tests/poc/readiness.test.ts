import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type * as Fs from "node:fs";
import type * as Viem from "viem";

const mocks = vi.hoisted(() => ({ clients: new Map<string, any>() }));
// Never inspect or load an operator's env files, even on the pre-fix CLI path.
vi.mock("node:fs", async (original) => ({ ...await original<typeof Fs>(), existsSync: () => false }));
vi.mock("viem", async (original) => ({
  ...await original<typeof Viem>(),
  http: (url: string) => url,
  createPublicClient: ({ transport }: { transport: string }) => mocks.clients.get(transport),
}));

const key = `0x${"12".repeat(32)}` as const;
const a = "https://primary.invalid/private-primary";
const b = "https://secondary.invalid/private-secondary";
const hash = `0x${"ab".repeat(32)}`;
const block = (number: bigint) => ({ number, hash });
const fixtureEnv = () => ({
  NODE_ENV: "test" as const, WALLET_PROVIDER: "privy", PRIVY_APP_ID: "synthetic-app", PRIVY_APP_SECRET: "synthetic-secret",
  PIMLICO_API_KEY: "synthetic_pimlico_key", ALCHEMY_RPC_URL: a, CONFIRMATION_RPC_URL: b,
  MOCK_USDC_ADDRESS: `0x${"34".repeat(20)}`, TREASURY_PRIVATE_KEY: key,
  TREASURY_ADDRESS: privateKeyToAccount(key).address,
});
function client(safe = 100n) {
  return {
    getChainId: vi.fn(async () => 11155111),
    getBlock: vi.fn(async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => block(blockTag === "safe" ? safe : blockNumber!)),
    getCode: vi.fn(async () => "0x1234"),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => functionName === "decimals" ? 6 : 10_000_000n),
    getBalance: vi.fn(async () => 1_000_000_000_000_000_000n),
  };
}
const fetchReadOnly = vi.fn(async (_url: string, init: RequestInit) => {
  const request = JSON.parse(String(init.body));
  if (request.method !== "eth_supportedEntryPoints") throw new Error("unexpected potentially effectful RPC");
  return { ok: true, status: 200, json: async () => ({ result: ["0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789"] }) };
});
let savedEnv: NodeJS.ProcessEnv;
let savedExit: typeof process.exitCode;
let lines: string[];
beforeEach(() => {
  vi.resetModules();
  savedEnv = process.env; savedExit = process.exitCode;
  process.env = fixtureEnv(); process.exitCode = 0;
  lines = []; mocks.clients.clear(); mocks.clients.set(a, client()); mocks.clients.set(b, client(105n));
  vi.spyOn(console, "log").mockImplementation((...args) => { lines.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args) => { lines.push(args.join(" ")); });
  vi.stubGlobal("fetch", fetchReadOnly);
});
afterEach(() => { process.env = savedEnv; process.exitCode = savedExit; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
// Import the CLI module boundary while supplying only synthetic environment/dependencies.
async function preflight() {
  const module = await vi.importActual<{ runPreflight(env: NodeJS.ProcessEnv): boolean }>("../../scripts/poc/preflight-poc.mjs");
  return module.runPreflight(process.env);
}
async function diagnose() {
  const module = await vi.importActual<{ runDiagnostics(options: { env: NodeJS.ProcessEnv }): Promise<boolean> }>("../../scripts/poc/sepolia-diagnostics.mjs");
  return module.runDiagnostics({ env: process.env });
}
function expectPrivateOutput() {
  const output = lines.join("\n");
  for (const secret of [a, b, key, "private-primary", "private-secondary", "synthetic_pimlico_key", "synthetic-secret"]) {
    expect(output).not.toContain(secret);
  }
}

describe("offline runtime-equivalent configuration", () => {
  it.each([undefined, a, "https://PRIMARY.invalid.:443/other?key=alias", "http://secondary.invalid/rpc"])("rejects absent, duplicate, normalized alias or non-HTTPS secondary: %s", async (secondary) => {
    if (secondary === undefined) delete process.env.CONFIRMATION_RPC_URL;
    else process.env.CONFIRMATION_RPC_URL = secondary;
    expect(await preflight()).toBe(false); expectPrivateOutput();
  });
  it("accepts two distinct HTTPS readers without network", async () => {
    expect(await preflight()).toBe(true); expectPrivateOutput();
  });
  it("needs no external configuration in simulated mode", async () => {
    process.env = { NODE_ENV: "test", WALLET_PROVIDER: "simulated" };
    expect(await preflight()).toBe(true);
  });
});

describe("read-only dual-reader readiness", () => {
  it.each([undefined, a, "https://PRIMARY.invalid.:443/other?key=alias", "http://secondary.invalid/rpc"])("rejects invalid secondary configuration before consulting services: %s", async (secondary) => {
    if (secondary === undefined) delete process.env.CONFIRMATION_RPC_URL;
    else process.env.CONFIRMATION_RPC_URL = secondary;
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it("accepts unequal safe tips with a shared canonical minimum checkpoint", async () => {
    expect(await diagnose()).toBe(true); expectPrivateOutput();
  });
  it.each(["primary", "secondary"])("rejects wrong chain on %s", async (source) => {
    mocks.clients.get(source === "primary" ? a : b).getChainId.mockResolvedValue(1);
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it.each(["primary", "secondary"])("rejects absent safe block on %s", async (source) => {
    mocks.clients.get(source === "primary" ? a : b).getBlock.mockResolvedValue(null);
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it.each(["primary", "secondary"])("rejects unsupported safe tag on %s without leaking provider errors", async (source) => {
    const error = new Error(`${b} ${key}`); error.name = `${b} ${key}`;
    mocks.clients.get(source === "primary" ? a : b).getBlock.mockRejectedValue(error);
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it("rejects unavailable secondary", async () => {
    mocks.clients.get(b).getChainId.mockRejectedValue(new Error(b));
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it("rejects disagreement at the common canonical checkpoint", async () => {
    mocks.clients.get(b).getBlock.mockImplementation(async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => ({ number: blockTag === "safe" ? 105n : blockNumber, hash: `0x${"cd".repeat(32)}` }));
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it("rejects a source whose numbered safe head differs from its safe tag", async () => {
    mocks.clients.get(b).getBlock.mockImplementation(async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => ({ number: blockTag === "safe" ? 105n : blockNumber, hash: blockNumber === 105n ? `0x${"cd".repeat(32)}` : hash }));
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
  it.each(["bytecode", "decimals", "ETH", "mUSDC", "bundler"])("retains existing readiness failure for %s", async (check) => {
    const primary = mocks.clients.get(a);
    if (check === "bytecode") primary.getCode.mockResolvedValue("0x");
    if (check === "decimals") primary.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => functionName === "decimals" ? 18 : 10_000_000n);
    if (check === "ETH") primary.getBalance.mockResolvedValue(0n);
    if (check === "mUSDC") primary.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => functionName === "decimals" ? 6 : 0n);
    if (check === "bundler") vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ result: [] }) }));
    expect(await diagnose()).toBe(false); expectPrivateOutput();
  });
});
