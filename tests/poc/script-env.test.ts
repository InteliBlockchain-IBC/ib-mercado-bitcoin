import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";

const loader = pathToFileURL(resolve("scripts/poc/script-env.mjs")).href;
const cli = resolve("scripts/poc/preflight-poc.mjs");
function fixture(run: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "bridge-env-"));
  try { run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}
function child(directory: string, code: string, extra = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", `import {loadEnvFiles} from ${JSON.stringify(loader)};${code}`], {
    cwd: directory, env: { PATH: process.env.PATH, NODE_ENV: "test", ...extra }, encoding: "utf8",
  });
}
describe("Next mode-matched synthetic environment", () => {
  it("uses explicit modes under test, refreshes cached files and preserves shell precedence", () => fixture((directory) => {
    for (const [file, value] of Object.entries({ ".env": "base", ".env.local": "local", ".env.development": "dev", ".env.development.local": "dev-local", ".env.production.local": "prod-local", ".env.test": "test" })) {
      writeFileSync(join(directory, file), `VALUE=${value}\n`);
    }
    const result = child(directory, `loadEnvFiles({mode:'development'}); console.log(process.env.VALUE,process.env.NODE_ENV); loadEnvFiles({mode:'production'}); console.log(process.env.VALUE,process.env.NODE_ENV); process.env.VALUE='shell'; loadEnvFiles({mode:'development'}); console.log(process.env.VALUE);`);
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["dev-local test", "prod-local test", "shell"]);
    expect(child(directory, `loadEnvFiles();console.log(process.env.VALUE)`).stdout.trim()).toBe("test");
  }));
  it("expands variables and honors shell over production.local", () => fixture((directory) => {
    writeFileSync(join(directory, ".env.production.local"), "VALUE=file\nEXPANDED=$VALUE/suffix\n");
    const result = child(directory, `loadEnvFiles({mode:'production'});console.log(process.env.EXPANDED)`, { VALUE: "shell" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("shell/suffix");
  }));
  it("preflight CLI reads only its synthetic cwd and fails strict misconfiguration", () => fixture((directory) => {
    writeFileSync(join(directory, ".env.development.local"), "WALLET_PROVIDER=invalid-synthetic\n");
    const result = spawnSync(process.execPath, [cli], { cwd: directory, env: { PATH: process.env.PATH, NODE_ENV: "development" }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("WALLET_PROVIDER");
    expect(result.stderr).not.toContain("invalid-synthetic");
    const key = `0x${"12".repeat(32)}` as const;
    writeFileSync(join(directory, ".env.local"), [
      "WALLET_PROVIDER=privy", "PRIVY_APP_ID=synthetic", "PRIVY_APP_SECRET=synthetic",
      "ALCHEMY_RPC_URL=https://primary.invalid", "CONFIRMATION_RPC_URL=https://secondary.invalid",
      "PIMLICO_API_KEY=synthetic_key", `MOCK_USDC_ADDRESS=0x${"34".repeat(20)}`,
      `TREASURY_PRIVATE_KEY=${key}`, `TREASURY_ADDRESS=${privateKeyToAccount(key).address}`,
    ].join("\n"));
    writeFileSync(join(directory, ".env.development.local"), "CONFIRMATION_RPC_URL=https://primary.invalid\n");
    for (const script of [cli, resolve("scripts/poc/sepolia-diagnostics.mjs")]) {
      const invalid = spawnSync(process.execPath, [script], { cwd: directory, env: { PATH: process.env.PATH, NODE_ENV: "development" }, encoding: "utf8" });
      expect(invalid.status).toBe(1);
      expect(invalid.stdout + invalid.stderr).toContain("CONFIRMATION_RPC_URL deve ter origem distinta de ALCHEMY_RPC_URL.");
      expect(invalid.stdout + invalid.stderr).not.toContain("https://primary.invalid");
      expect(invalid.stdout + invalid.stderr).not.toContain(key);
    }
  }));
  it("fails closed without disclosing expansion errors", () => fixture((directory) => {
    writeFileSync(join(directory, ".env"), "SECRET=$SECRET\n");
    const result = child(directory, `try {loadEnvFiles()} catch(e) {console.error(e.message);process.exitCode=1}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("Falha ao carregar configuração de ambiente; nenhum valor foi exibido.\n");
  }));
  it("walks the complete development precedence and accepts an explicit directory", () => fixture((directory) => {
    const files = [".env.development.local", ".env.local", ".env.development", ".env"];
    files.forEach((file, index) => writeFileSync(join(directory, file), `VALUE=level-${index}\n`));
    for (let index = 0; index < files.length; index++) {
      const result = child(directory, `loadEnvFiles({directory:${JSON.stringify(directory)},mode:'development'});console.log(process.env.VALUE)`);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(`level-${index}`);
      rmSync(join(directory, files[index]));
    }
  }));
  it("honors production and test mode-local files over other files", () => fixture((directory) => {
    writeFileSync(join(directory, ".env.local"), "VALUE=local\n");
    writeFileSync(join(directory, ".env.production.local"), "VALUE=production-local\n");
    writeFileSync(join(directory, ".env.test.local"), "VALUE=test-local\n");
    expect(child(directory, `loadEnvFiles();console.log(process.env.VALUE)`, { NODE_ENV: "production" }).stdout.trim()).toBe("production-local");
    expect(child(directory, `loadEnvFiles();console.log(process.env.VALUE)`).stdout.trim()).toBe("test-local");
  }));
});
