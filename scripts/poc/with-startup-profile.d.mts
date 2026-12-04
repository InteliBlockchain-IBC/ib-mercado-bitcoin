import type { StartupBaseEnvironment, StartupEnvironment, StartupProfile } from "./startup-profile.mjs";

export type StartupCommandName = "dev" | "build" | "start" | "preflight" | "diagnose";
export type StartupCommandArgs =
  | [scriptPath: string]
  | [nextPath: string, command: "build"]
  | [nextPath: string, command: "dev" | "start", hostnameFlag: "--hostname", hostname: "127.0.0.1"];
export interface StartupLaunch<Base extends StartupBaseEnvironment = NodeJS.ProcessEnv> {
  profile: Readonly<StartupProfile>;
  args: StartupCommandArgs;
  env: StartupEnvironment<Base>;
}

export function startupCommand<Base extends StartupBaseEnvironment = NodeJS.ProcessEnv>(
  argv: readonly string[],
  baseEnv?: Base,
): StartupLaunch<Base>;
