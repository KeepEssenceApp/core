// Command line of import-d1.ts: `node dist/import-d1.mjs <export.sql> <out.sqlite> ...`.
import { main } from "../import-d1";

process.exit(main(process.argv.slice(2)));
