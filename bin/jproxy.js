#!/usr/bin/env node
import { runCLI } from '../dist/jproxy.esm.js';

runCLI(process.argv.slice(2)).catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
