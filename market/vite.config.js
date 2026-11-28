import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(fileURLToPath(import.meta.url));
const tradecanvas = path.resolve(root, "../.tradecanvas/packages");

export default defineConfig({
  root,
  resolve: {
    alias: [
      { find: "@tradecanvas/commons", replacement: path.join(tradecanvas, "commons/src/index.ts") },
      { find: "@tradecanvas/core", replacement: path.join(tradecanvas, "core/src/index.ts") },
      { find: "@tradecanvas/chart/widget", replacement: path.join(tradecanvas, "library/src/widget/index.ts") },
      { find: "@tradecanvas/chart", replacement: path.join(tradecanvas, "library/src/index.ts") }
    ]
  },
  build: {
    outDir: "assets/build",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: path.join(root, "assets/js/app.js"),
      output: { entryFileNames: "app.js", chunkFileNames: "chunks/[name]-[hash].js", assetFileNames: "assets/[name]-[hash][extname]" }
    }
  }
});
