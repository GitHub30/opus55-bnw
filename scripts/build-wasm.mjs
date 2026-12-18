#!/usr/bin/env node
/**
 * `npm run wasm`: builds the Rust crate in wasm/ for wasm32-unknown-unknown (release) and writes the
 * module, without custom sections (names, producers, target_features), to src/wasm/steelwake.wasm — the
 * committed artifact Vite bundles (hashed, under dist/assets/).
 *
 * Cargo runs with wasm/ as working directory because cargo reads wasm/.cargo/config.toml (simd128) from
 * the working directory, not from --manifest-path.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const crate = join(root, 'wasm');
const target = 'wasm32-unknown-unknown';
const built = join(crate, 'target', target, 'release', 'steelwake_wasm.wasm');
const out = join(root, 'src', 'wasm', 'steelwake.wasm');

/** cargo from PATH, else rustup's default location (non-login shells often lack ~/.cargo/bin). */
function cargoBin() {
  const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' });
  if (probe.status === 0) return 'cargo';
  const local = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  if (existsSync(local)) return local;
  console.error('[wasm] cargo not found: install Rust (https://rustup.rs) and `rustup target add wasm32-unknown-unknown`');
  process.exit(1);
}

const res = spawnSync(cargoBin(), ['build', '--release', '--target', target, '--manifest-path', 'Cargo.toml'], {
  cwd: crate,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (res.status !== 0) process.exit(res.status ?? 1);

/** Drops every custom section (id 0) from a WebAssembly binary. */
function stripCustomSections(bin) {
  if (bin.readUInt32LE(0) !== 0x6d736100) throw new Error('not a WebAssembly module');
  const parts = [bin.subarray(0, 8)];
  let p = 8;
  while (p < bin.length) {
    const start = p;
    const id = bin[p++];
    let size = 0;
    let shift = 0;
    for (;;) {
      const b = bin[p++];
      size |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
    }
    size >>>= 0;
    const end = p + size;
    if (end > bin.length) throw new Error('truncated section');
    if (id !== 0) parts.push(bin.subarray(start, end));
    p = end;
  }
  return Buffer.concat(parts);
}

const raw = readFileSync(built);
const stripped = stripCustomSections(raw);
await WebAssembly.compile(stripped); // still a valid module
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, stripped);
console.log(`[wasm] ${out.slice(root.length + 1)}: ${(stripped.length / 1024).toFixed(1)} KB (${raw.length - stripped.length} bytes of custom sections stripped)`);
