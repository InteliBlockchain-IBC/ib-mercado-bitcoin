import nextEnv from "@next/env";
import { pathToFileURL } from "node:url";

export function isMainScript(url) {
  return !!process.argv[1] && pathToFileURL(process.argv[1]).href === url;
}

const { loadEnvConfig, updateInitialEnv } = nextEnv;
let previousParsed = {};
const loadError = () => new Error("Falha ao carregar configuração de ambiente; nenhum valor foi exibido.");

/** Next's loader, with explicit mode selection and refreshed shell/cache state. */
export function loadEnvFiles({ directory = process.cwd(), mode = process.env.NODE_ENV ?? "development" } = {}) {
  if (!["development", "production", "test"].includes(mode)) throw loadError();
  const snapshot = { ...process.env };
  const shell = { ...snapshot };
  for (const [key, value] of Object.entries(previousParsed)) {
    if (shell[key] === value) delete shell[key];
  }
  delete shell.__NEXT_PROCESSED_ENV;
  shell.NODE_ENV = mode;
  // @next/env retains an initial snapshot across forceReload calls. Refresh it
  // as well as the file cache so previous file values never become shell values.
  const baseline = {};
  for (const key of Object.keys(nextEnv.initialEnv ?? {})) baseline[key] = undefined;
  Object.assign(baseline, shell);
  updateInitialEnv(baseline);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, shell);
  let failed = false;
  try {
    const result = loadEnvConfig(directory, mode === "development", {
      info() {},
      error() { failed = true; },
    }, true);
    if (failed) throw loadError();
    previousParsed = result.parsedEnv ?? {};
  } catch {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, snapshot);
    throw loadError();
  } finally {
    if (snapshot.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = snapshot.NODE_ENV;
    updateInitialEnv({ NODE_ENV: snapshot.NODE_ENV });
  }
}
