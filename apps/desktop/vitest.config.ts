import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/__tests__/setup.ts",
    css: false,
    // 端到端集成用例包含多轮用户交互，放宽单测超时避免 CI 2 核环境偶发 5s 超时
    testTimeout: 15000,
  },
});
