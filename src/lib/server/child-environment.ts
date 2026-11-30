import { tmpdir } from "node:os";

const RUNTIME_VARIABLES = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] as const;

export function childEnvironment(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const entries = RUNTIME_VARIABLES.flatMap((name) => {
    const key = Object.keys(source).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    const value = key === undefined ? undefined : source[key];
    return value === undefined ? [] : [[name, value]];
  });
  const environment: Record<string, string> = Object.fromEntries(entries);
  return { ...environment, TMPDIR: environment.TMPDIR ?? tmpdir() };
}
