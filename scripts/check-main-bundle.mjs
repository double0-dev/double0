#!/usr/bin/env node
// Fail unless the built main bundle has its VITE_* values inlined and carries
// the official-build flag exactly when the build was asked for one.
//
//
//   node scripts/check-main-bundle.mjs            # official when VITE_OFFICIAL_BUILD=1
//   node scripts/check-main-bundle.mjs --bundle out/main/index.js
//
// Exit 1 with one line per problem.
import { readFileSync } from 'node:fs';
import { checkMainBundle } from './main-env.mjs';

const argv = process.argv.slice(2);
let bundle = 'out/main/index.js';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--bundle' && argv[i + 1]) bundle = argv[++i];
  else {
    console.error(`unknown argument: ${argv[i]}`);
    process.exit(2);
  }
}
let source;
try {
  source = readFileSync(bundle, 'utf8');
} catch {
  console.error(`✖ ${bundle} not found - build first`);
  process.exit(1);
}
const official = process.env.VITE_OFFICIAL_BUILD === '1';
const problems = checkMainBundle(source, { official });
if (problems.length > 0) {
  for (const p of problems) console.error(`✖ ${p}`);
  process.exit(1);
}
console.log(`✔ ${bundle}: ${official ? 'an official build' : 'a local build'}, values inlined`);
