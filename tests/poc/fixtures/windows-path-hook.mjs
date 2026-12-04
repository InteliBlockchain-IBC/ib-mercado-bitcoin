// Only loaded explicitly by the synthetic CLI regression child processes.
// Real Windows path semantics; all filesystem targets stay in temporary files.
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const path = require("node:path");
const fs = require("node:fs");
const sqlite = require("node:sqlite");
const files = JSON.parse(process.env.POC_TEST_WINDOWS_FILES);
const databases = JSON.parse(process.env.POC_TEST_WINDOWS_DATABASES);
const drive = process.env.POC_TEST_WINDOWS_DRIVE;
const accessLog = process.env.POC_TEST_WINDOWS_ACCESS;
const originalOpen = fs.openSync;
const OriginalDatabase = sqlite.DatabaseSync;
function mapped(kind, value, targets) {
  if (typeof value !== "string") return value;
  const windows = value.replaceAll("/", "\\");
  const qualified = /^\\(?!\\)/.test(windows) ? `${drive}:${windows}` : windows;
  if (!Object.hasOwn(targets, qualified)) return value;
  fs.appendFileSync(accessLog, JSON.stringify({ kind, path: value }) + "\n");
  return targets[qualified];
}
path.isAbsolute = path.win32.isAbsolute;
path.parse = path.win32.parse;
path.sep = path.win32.sep;
fs.openSync = (value, flags, mode) => originalOpen(mapped("profile", value, files), flags, mode);
sqlite.DatabaseSync = class extends OriginalDatabase {
  constructor(value, options) { super(mapped("database", value, databases), options); }
};
syncBuiltinESMExports();
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.hostname.endsWith(".invalid")) throw new Error("Unexpected synthetic RPC host");
  const request = JSON.parse(String(init?.body));
  fs.appendFileSync(accessLog, JSON.stringify({ kind: "rpc", method: request.method }) + "\n");
  let result;
  if (request.method === "eth_chainId") result = "0xaa36a7";
  else if (request.method === "eth_getBalance") result = "0x0";
  else if (request.method === "eth_call") result = "0x" + "00".repeat(32);
  else throw new Error("Unexpected synthetic RPC method");
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), { headers: { "content-type": "application/json" } });
};
