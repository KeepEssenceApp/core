// Bundles the Node entry point into dist/server.mjs. Packages stay external (they are loaded from node_modules).
import { build } from "esbuild";

await build({
  entryPoints: ["src/node/server.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  sourcemap: true,
  logLevel: "info",
});
