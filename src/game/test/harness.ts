/**
 * Tiny bridge to Node's built-in test runner for the sim unit tests (`npx tsx --test src/game/test/*.test.ts`).
 *
 * The project tsconfig only loads the `vite/client` types, so `import 'node:test'` would not type-check.
 * The runner is therefore loaded through a non-literal dynamic import (typed locally below) and the
 * assertions are plain functions — no ambient declarations that could clash with @types/node.
 */
type TestFn = (name: string, fn: () => void | Promise<void>) => unknown;

const runner = (await import(/* @vite-ignore */ ['node', 'test'].join(':'))) as { test: TestFn };

/** node:test `test()`. */
export const test: TestFn = runner.test;

export function ok(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

export function eq<T>(actual: T, expected: T, msg: string): void {
  if (!Object.is(actual, expected)) throw new Error(`assertion failed: ${msg} — expected ${String(expected)}, got ${String(actual)}`);
}

export function near(actual: number, expected: number, tol: number, msg: string): void {
  if (!(Math.abs(actual - expected) <= tol)) throw new Error(`assertion failed: ${msg} — expected ${expected} ± ${tol}, got ${actual}`);
}

export function deepEq(actual: unknown, expected: unknown, msg: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`assertion failed: ${msg}\n  expected ${b.slice(0, 400)}\n  got      ${a.slice(0, 400)}`);
}
