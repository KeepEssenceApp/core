// Bundles the Node entry point into dist/server.mjs, and the migration tools beside it (dist/import-d1.mjs).
// Packages stay external (they are loaded from node_modules).
import { build } from "esbuild";

await build({
  entryPoints: { server: "src/node/server.ts", "import-d1": "src/node/tools/import-d1.ts" },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  packages: "external",
  sourcemap: true,
  logLevel: "info",
});
