import { test, onTestFinished, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ROOT, readPinnedCircuit, TRUST } from "../../experiments/private-ledger-snapshot/lib/artifacts.ts";
import { createHash } from "node:crypto";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "mb-pinned-circuit-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "circuit");
  mkdirSync(join(source, "src"), { recursive: true });
  copyFileSync(join(ROOT, "circuit/Nargo.toml"), join(source, "Nargo.toml"));
  copyFileSync(join(ROOT, "circuit/src/main.nr"), join(source, "src/main.nr"));
  const artifact = join(directory, "circuit.json");
  copyFileSync(join(ROOT, "release/circuit.json"), artifact);
  return { source, artifact };
}

test("artefato portátil conserva o bytecode fixado sem depender de Nargo", () => {
  const circuit = readPinnedCircuit();
  expect(createHash("sha256").update(Buffer.from(circuit.bytecode, "base64")).digest("hex")).toBe(TRUST.circuitDigest);
});

test("trocar apenas o ABI do artefato portátil é recusado", () => {
  const { source, artifact } = fixture();
  const value = JSON.parse(readFileSync(artifact, "utf8"));
  writeFileSync(artifact, JSON.stringify({ ...value, abi: { ...value.abi, parameters: [] } }));
  expect(() => readPinnedCircuit(artifact, source)).toThrow(/UNTRUSTED/);
});

test("fontes alteradas não passam pela preparação portátil", () => {
  const { source, artifact } = fixture();
  writeFileSync(join(source, "src/main.nr"), "fn main() {}\n");
  expect(() => readPinnedCircuit(artifact, source)).toThrow(/UNTRUSTED/);
});

test("checkout CRLF do Windows preserva os mesmos pins de texto", () => {
  const { source, artifact } = fixture();
  for (const path of [join(source, "Nargo.toml"), join(source, "src/main.nr"), artifact]) {
    writeFileSync(path, readFileSync(path, "utf8").replace(/\r?\n/g, "\r\n"));
  }
  expect(readPinnedCircuit(artifact, source).bytecode).toBe(readPinnedCircuit().bytecode);
});

test("artefato distribuído contém apenas ABI e bytecode, sem metadados do computador de compilação", () => {
  const artifact = JSON.parse(readFileSync(join(ROOT, "release/circuit.json"), "utf8"));
  expect(Object.keys(artifact).sort()).toEqual(["abi", "bytecode"]);
});
