import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      vscode: path.resolve(__dirname, "tests/mocks/vscode.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: ["node_modules", "dist", "tests/fixtures/**"],
    testTimeout: 15_000,
    maxWorkers: 4,
    clearMocks: true,
    restoreMocks: true,
  },
});
