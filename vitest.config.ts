import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Integration tests call the real LLM API and only run when explicitly enabled.
    exclude: process.env.RUN_LLM_INTEGRATION ? [] : ["tests/integration/**"],
  },
});
