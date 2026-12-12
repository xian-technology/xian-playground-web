import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// DOM tests load the locally built WebAssembly VM through Vite.
const vmPath = realpathSync(fileURLToPath(new URL("./node_modules/@xian-tech/vm", import.meta.url)));

export default defineConfig({
  server: { fs: { allow: [fileURLToPath(new URL(".", import.meta.url)), vmPath] } },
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
