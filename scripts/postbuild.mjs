#!/usr/bin/env node
/**
 * Runs scripts/postbuild.ts through tsx (it imports the TypeScript dictionaries and game ids).
 * Usage: node scripts/postbuild.mjs [--dist=dist]
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync('npx', ['--no-install', 'tsx', 'scripts/postbuild.ts', ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (result.error) console.error('[postbuild] could not start tsx:', result.error.message);
process.exit(result.status ?? 1);
