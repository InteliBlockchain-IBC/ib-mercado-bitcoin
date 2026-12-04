export function isMainScript(url: string): boolean;
export function loadEnvFiles(options?: {
  directory?: string;
  mode?: "development" | "production" | "test";
}): void;
