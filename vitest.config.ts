import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // From the working directory, not this file: mutation tools run the suite
    // in a symlinked copy of the repo whose config resolves to the original.
    alias: { "@": join(process.cwd(), "src") },
  },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/unit/**/*.test.tsx"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/lib/**/*.ts", "src/components/playground/**/*.ts", "src/components/playground/**/*.tsx"],
      reporter: ["text-summary", "lcov"],
    },
  },
});
