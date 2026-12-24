#!/usr/bin/env node
// Checks that src/collector-pin.json holds a complete pin (S-1).
//
// Usage: node scripts/check-collector-pin.js [--strict]
// With --strict an unset or malformed pin fails (exit 1); without it, it only warns.
const { validatePin } = require('../src/collector');

const strict = process.argv.includes('--strict');
try {
  const pin = validatePin();
  console.log(`Collector pin OK: pse-data-collector ${pin.version}`);
} catch (error) {
  console.log(`::${strict ? 'error' : 'warning'} title=Collector pin::${error.message}`);
  process.exitCode = strict ? 1 : 0;
}
