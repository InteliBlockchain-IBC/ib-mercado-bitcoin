import { test, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("actual viem/ws boundary: handshake, errors and subscription reconnect", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--test", "--test-reporter=tap", "tests/fixtures/dependencies/viem-websocket-boundary.mjs"], {
    cwd: process.cwd(), timeout: 10_000,
    // No real SDK credentials, dotenv, financial RPC or inherited NODE_OPTIONS.
    env: { PATH: process.env.PATH, NODE_ENV: "test" },
  });
  expect(stdout).toMatch(/# pass 3/);
  expect(stdout).toMatch(/# fail 0/);
}, 15_000);
