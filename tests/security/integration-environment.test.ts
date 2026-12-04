import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

const setupUrl = new URL("../integration/load-env.ts", import.meta.url).href;

for (const mode of ["test", "production"] as const) {
  test(`integration setup loads Next ${mode === "test" ? "development despite Vitest" : "explicit production"} precedence and expansion`, () => {
    const directory = mkdtempSync(join(tmpdir(), "integration-env-"));
    try {
      writeFileSync(join(directory, ".env"), "INTEGRATION_PROBE=base\n");
      writeFileSync(join(directory, ".env.local"), "INTEGRATION_PROBE=local\n");
      writeFileSync(join(directory, ".env.development.local"), "INTEGRATION_BASE=expanded\nINTEGRATION_PROBE=development-$INTEGRATION_BASE\n");
      writeFileSync(join(directory, ".env.production.local"), "INTEGRATION_BASE=expanded\nINTEGRATION_PROBE=production-$INTEGRATION_BASE\n");
      // Exercise setup-module loading in an isolated process, never the repository's real env.
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import ${JSON.stringify(setupUrl)}; console.log(JSON.stringify({probe:process.env.INTEGRATION_PROBE,mode:process.env.NODE_ENV}));`], {
        cwd: directory,
        env: { NODE_ENV: mode, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const lastLine = result.stdout.trim().split("\n").at(-1)!;
      expect(JSON.parse(lastLine)).toEqual({ probe: `${mode === "test" ? "development" : "production"}-expanded`, mode });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}
