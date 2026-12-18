/**
 * Tiny WGSL preprocessor: `#if EXPR`, `#ifdef NAME`, `#ifndef NAME`, `#elif EXPR`, `#else`, `#endif`, and
 * `#include <name>` (resolved through a chunk table). EXPR supports defined(NAME), NAME, integer literals,
 * !, &&, ||, ==, !=, <, >, <=, >= and parentheses. Defines are substituted nowhere else — use WGSL `const`s
 * (emitted by the caller) for values.
 */

export type Defines = Record<string, number | boolean | string | undefined>;

export function preprocess(src: string, defines: Defines, chunks: Record<string, string> = {}, depth = 0): string {
  if (depth > 8) throw new Error('WGSL #include nesting too deep');
  const out: string[] = [];
  // stack entries: [active, anyBranchTaken, parentActive]
  const stack: [boolean, boolean, boolean][] = [];
  const active = () => (stack.length ? stack[stack.length - 1][0] : true);
  const lines = src.split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('#')) {
      const m = /^#(\w+)\s*(.*)$/.exec(t);
      const dir = m?.[1] ?? '';
      const arg = (m?.[2] ?? '').replace(/\/\/.*$/, '').trim();
      if (dir === 'if' || dir === 'ifdef' || dir === 'ifndef') {
        const parent = active();
        const cond = dir === 'if' ? evalExpr(arg, defines) : dir === 'ifdef' ? isDefined(arg, defines) : !isDefined(arg, defines);
        stack.push([parent && cond, cond, parent]);
        continue;
      }
      if (dir === 'elif') {
        const top = stack[stack.length - 1];
        if (!top) throw new Error('#elif without #if');
        const cond = !top[1] && evalExpr(arg, defines);
        top[0] = top[2] && cond;
        if (cond) top[1] = true;
        continue;
      }
      if (dir === 'else') {
        const top = stack[stack.length - 1];
        if (!top) throw new Error('#else without #if');
        top[0] = top[2] && !top[1];
        top[1] = true;
        continue;
      }
      if (dir === 'endif') {
        if (!stack.pop()) throw new Error('#endif without #if');
        continue;
      }
      if (dir === 'include') {
        if (!active()) continue;
        const name = arg.replace(/^[<"]|[>"]$/g, '');
        const chunk = chunks[name];
        if (chunk === undefined) throw new Error(`WGSL #include <${name}> not found`);
        out.push(preprocess(chunk, defines, chunks, depth + 1));
        continue;
      }
    }
    if (active()) out.push(line);
  }
  if (stack.length) throw new Error('Unterminated #if in WGSL');
  return out.join('\n');
}

function isDefined(name: string, d: Defines): boolean {
  const v = d[name];
  return v !== undefined && v !== false;
}

function evalExpr(expr: string, d: Defines): boolean {
  const toks = expr.match(/defined\s*\(\s*\w+\s*\)|\w+|&&|\|\||==|!=|<=|>=|[!<>()]/g) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];
  const value = (name: string): number => {
    const v = d[name];
    if (v === undefined || v === false) return 0;
    if (v === true) return 1;
    const n = Number(v);
    return Number.isFinite(n) ? n : 1;
  };
  function primary(): number {
    const t = next();
    if (t === undefined) return 0;
    if (t === '!') return primary() ? 0 : 1;
    if (t === '(') {
      const v = or();
      next(); // ')'
      return v;
    }
    const dm = /^defined\s*\(\s*(\w+)\s*\)$/.exec(t);
    if (dm) return isDefined(dm[1], d) ? 1 : 0;
    if (/^\d+$/.test(t)) return Number(t);
    return value(t);
  }
  function cmp(): number {
    let a = primary();
    for (;;) {
      const op = peek();
      if (op === '==' || op === '!=' || op === '<' || op === '>' || op === '<=' || op === '>=') {
        next();
        const b = primary();
        a = op === '==' ? +(a === b) : op === '!=' ? +(a !== b) : op === '<' ? +(a < b) : op === '>' ? +(a > b) : op === '<=' ? +(a <= b) : +(a >= b);
      } else return a;
    }
  }
  function and(): number {
    let a = cmp();
    while (peek() === '&&') {
      next();
      const b = cmp();
      a = a && b ? 1 : 0;
    }
    return a;
  }
  function or(): number {
    let a = and();
    while (peek() === '||') {
      next();
      const b = and();
      a = a || b ? 1 : 0;
    }
    return a;
  }
  return or() !== 0;
}

/** Stable 32-bit string hash (FNV-1a) for pipeline cache keys. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
