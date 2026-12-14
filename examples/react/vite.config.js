import { defineConfig } from "vite";
import { readFileSync } from "node:fs";

export default defineConfig({
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  esbuild: { jsx: "automatic" },
  build: {
    outDir: "dist/apps/light-control",
    lib: {
      entry: "examples/react/index.tsx",
      formats: ["es"],
      fileName: () => "index.js",
    },
  },
  plugins: [
    {
      name: "app-manifest",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "app.json",
          source: readFileSync("examples/react/app.json"),
        });
      },
    },
  ],
});
