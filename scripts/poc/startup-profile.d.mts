import type { DatabaseSync } from "node:sqlite";

export type StartupMode = "development" | "production" | "test";
export interface StartupProfile {
  schema: "mbwb.poc.startup-profile.v1";
  mode: StartupMode;
  databasePath: string;
  ledgerId: string;
  rpcUrl: string;
  confirmationRpcUrl: string;
  tokenAddress: `0x${string}`;
  treasuryAddress: `0x${string}`;
}

export type StartupBaseEnvironment = Readonly<Record<string, string | undefined>>;
export interface StartupEnvironmentOverrides {
  NODE_ENV: StartupMode;
  WALLET_PROVIDER: "privy";
  MB_DATABASE_PATH: string;
  ALCHEMY_RPC_URL: string;
  CONFIRMATION_RPC_URL: string;
  MOCK_USDC_ADDRESS: `0x${string}`;
  TREASURY_ADDRESS: `0x${string}`;
}
export type StartupEnvironment<Base extends StartupBaseEnvironment = NodeJS.ProcessEnv> =
  Omit<Base, keyof StartupEnvironmentOverrides> & StartupEnvironmentOverrides;

export function readStartupProfile(absolutePath: string): Readonly<StartupProfile>;
export function startupEnvironment<Base extends StartupBaseEnvironment>(
  profile: Readonly<StartupProfile>,
  baseEnv: Base,
): StartupEnvironment<Base>;
export function assertStartupLedger(db: DatabaseSync, profile: Readonly<StartupProfile>): void;
