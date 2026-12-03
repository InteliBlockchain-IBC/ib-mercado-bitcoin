import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function isMainScript(url) {
  return !!process.argv[1] && pathToFileURL(process.argv[1]).href === url;
}

/** Same precedence as Next: shell > .env.local > .env. No values are printed. */
export function loadEnvFiles() {
  for (const name of [".env.local", ".env"]) {
    const path = new URL(`../../${name}`, import.meta.url);
    if (existsSync(path)) process.loadEnvFile(path);
  }
}
