// Integration launch intent is development unless production was explicitly requested.
// Vitest itself sets NODE_ENV=test; it must not suppress Next's development env files.
import { loadEnvFiles } from "../../scripts/poc/script-env.mjs";

loadEnvFiles({
  mode: process.env.NODE_ENV === "production" ? "production" : "development",
});
