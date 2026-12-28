import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 版本号单一真源 = package.json 的 version（各仓语义化版本，口径见 VERSIONS.md）
const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8790",
    },
  },
  build: {
    outDir: "dist",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!/[\\/]node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/.test(id)) return;
          return "vendor-react";
        },
      },
    },
  },
  test: {
    alias: {
      // workerd 内置模块在 Node/vitest 下不存在；测试只加载 worker/index 的 re-export，
      // 用最小 stub 顶替，运行时（wrangler）不受影响。
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/stubs/cloudflare-workers.ts", import.meta.url),
      ),
    },
  },
});
