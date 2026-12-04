// Command line of import-files.ts: `node dist/import-files.mjs <copy of the bucket> <file directory> --db <core.sqlite>`.
import { main } from "../import-files";

process.exit(await main(process.argv.slice(2)));
