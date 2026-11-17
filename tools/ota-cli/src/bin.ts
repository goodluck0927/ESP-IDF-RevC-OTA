#!/usr/bin/env node
/**
 * revc-ota executable (run with node --import tsx, e.g. via
 * `npm run ota -- --help` from the repo root, or `tsx src/bin.ts`).
 */
import { mainFromArgv } from './cli.ts';

mainFromArgv(process.argv.slice(2)).then((code: number) => {
  process.exit(code);
});
