'use strict';
// Canonical production entry point only prepares signed artifacts; cannot publish or upload.
const { main } = require('../velopack-poc/package.cjs');
const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== '--version' || args[2] !== '--production-config') {
  console.error('Usage: npm run dist -- --version <reviewed-version> --production-config <approved runner config>');
  process.exitCode = 1;
} else main(args).catch(e => { console.error(e.message); process.exitCode = 1; });
