// Bundles the Node entry points into dist/: the server (dist/server.mjs), the migration tools beside it
// (dist/import-d1.mjs, dist/import-files.mjs), and the backup and restore commands (dist/backup.mjs, dist/restore.mjs).
// Packages stay external (they are loaded from node_modules).
import { build } from "esbuild";

await build({
  entryPoints: {
    server: "src/node/server.ts",
    "import-d1": "src/node/tools/import-d1.ts",
    "import-files": "src/node/tools/import-files.ts",
    backup: "src/node/backup-cli.ts",
    restore: "src/node/restore-cli.ts",
  },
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
