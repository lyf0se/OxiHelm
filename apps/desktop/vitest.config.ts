import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8")) as {
  version: string;
};

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/__tests__/setup.ts",
    css: false,
    // 端到端集成用例包含多轮用户交互，放宽单测超时避免 CI 2 核环境偶发 5s 超时
    testTimeout: 15000,
    // 限制并行 worker 数：多个重交互 E2E 套件同时跑满多核时会造成 15s 超时与异步断言抖动
    maxWorkers: 4,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/__tests__/**",
        "src/**/*.test.{ts,tsx}",
        "src/vite-env.d.ts",
        "src/types/**",
      ],
    },
  },
});
