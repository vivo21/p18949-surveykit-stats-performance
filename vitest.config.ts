import { defineConfig } from "vitest/config";
import path from "node:path";

// 判分跑在根 workspace：react/react-dom 强制解析到根 node_modules 单例，
// 否则 web/node_modules 的第二份 React 会让前端用例假红（Invalid hook call）。
export default defineConfig({
  resolve: {
    alias: {
      react: path.resolve(__dirname, "node_modules/react"),
      "react-dom": path.resolve(__dirname, "node_modules/react-dom")
    }
  },
  esbuild: {
    jsx: "automatic"
  },
  test: {
    include: ["verifier/*.test.ts", "verifier/*.test.tsx"],
    globalSetup: ["verifier/global-setup.mts"],
    // 五组用例共用同一个 surveykit 库与同一个被测服务：串行执行，
    // 且访问模式断言依赖 /api/__diag/last-sql 的「最近一次请求」记录。
    fileParallelism: false,
    testTimeout: 90000,
    hookTimeout: 240000,
    pool: "threads"
  }
});
