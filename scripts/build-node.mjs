// Bundles the Node entry points into dist/: the server, and the backup and restore commands. Packages stay external (they are loaded from node_modules).
import { build } from "esbuild";

await build({
  entryPoints: { server: "src/node/server.ts", backup: "src/node/backup-cli.ts", restore: "src/node/restore-cli.ts" },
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
