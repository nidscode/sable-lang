import type { Heap } from './gc.ts';
import { ArrayObj, type Value } from './value.ts';

/**
 * Builtin functions. Their static signatures live in the checker (several are
 * generic or overloaded, which user functions cannot express yet); this file
 * holds the runtime side. `len` and `str` compile to dedicated opcodes, but
 * keep implementations here so every builtin has one.
 */
export const BUILTINS = [
  'print', 'len', 'push', 'pop', 'str', 'int', 'float',
  'sqrt', 'floor', 'ceil', 'round', 'abs', 'min', 'max', 'pow',
  'clock', 'random', 'assert', 'substr', 'chr', 'ord', 'join', 'split',
] as const;

export type BuiltinName = (typeof BUILTINS)[number];

export const BUILTIN_IDS: ReadonlyMap<string, number> = new Map(BUILTINS.map((n, i) => [n, i]));

/** A runtime error raised by a builtin; the VM adds the stack trace. */
export class BuiltinError extends Error {}

export interface BuiltinHost {
  readonly heap: Heap;
  write(line: string): void;
  random(): number;
}

type Impl = (host: BuiltinHost, args: Value[]) => Value;

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

function toInt(x: number): number {
  if (!Number.isFinite(x)) throw new BuiltinError(`cannot convert ${x} to int`);
  const t = Math.trunc(x);
  if (t < INT_MIN || t > INT_MAX) throw new BuiltinError(`${x} is out of range for int`);
  return t | 0;
}

function arr(v: Value): ArrayObj {
  const a = v as ArrayObj;
  if (a.freed) throw new Error('internal error: builtin received an object freed by the garbage collector');
  return a;
}

const IMPLS: Record<BuiltinName, Impl> = {
  print: (host, args) => {
    host.write(args.join(' '));
    return null;
  },
  len: (_, [x]) => (typeof x === 'string' ? x.length : arr(x).items.length),
  push: (host, [a, v]) => {
    arr(a).items.push(v);
    host.heap.resized(8);
    return null;
  },
  pop: (host, [a]) => {
    const items = arr(a).items;
    if (items.length === 0) throw new BuiltinError('pop from an empty array');
    host.heap.resized(-8);
    return items.pop()!;
  },
  str: (_, [x]) => String(x),
  int: (_, [x]) => {
    if (typeof x === 'number') return toInt(x);
    const s = (x as string).trim();
    if (!/^[+-]?\d+$/.test(s)) throw new BuiltinError(`cannot parse ${JSON.stringify(x)} as int`);
    return toInt(Number(s));
  },
  float: (_, [x]) => {
    if (typeof x === 'number') return x;
    const s = (x as string).trim();
    const special: Record<string, number> = { nan: NaN, inf: Infinity, '+inf': Infinity, '-inf': -Infinity };
    if (s in special) return special[s];
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
      throw new BuiltinError(`cannot parse ${JSON.stringify(x)} as float`);
    }
    return Number(s);
  },
  sqrt: (_, [x]) => Math.sqrt(x as number),
  floor: (_, [x]) => toInt(Math.floor(x as number)),
  ceil: (_, [x]) => toInt(Math.ceil(x as number)),
  round: (_, [x]) => toInt(Math.round(x as number)),
  abs: (_, [x]) => Math.abs(x as number),
  min: (_, [a, b]) => Math.min(a as number, b as number),
  max: (_, [a, b]) => Math.max(a as number, b as number),
  pow: (_, [a, b]) => Math.pow(a as number, b as number),
  clock: () => performance.now() / 1000,
  random: (host) => host.random(),
  assert: (_, [cond, message]) => {
    if (cond !== true) throw new BuiltinError(message === undefined ? 'assertion failed' : `assertion failed: ${message}`);
    return null;
  },
  substr: (_, [s, start, end]) => {
    const str = s as string;
    const a = start as number;
    const b = end as number;
    if (a < 0 || b < a || b > str.length) {
      throw new BuiltinError(`substr range ${a}..${b} is out of bounds for a string of length ${str.length}`);
    }
    return str.slice(a, b);
  },
  chr: (_, [n]) => {
    const code = n as number;
    if (code < 0 || code > 0x10ffff) throw new BuiltinError(`chr: ${code} is not a valid code point`);
    return String.fromCodePoint(code);
  },
  ord: (_, [s]) => {
    const str = s as string;
    if (str.length === 0) throw new BuiltinError('ord of an empty string');
    return str.codePointAt(0)!;
  },
  join: (_, [a, sep]) => arr(a).items.join(sep as string),
  split: (host, [s, sep]) => {
    const parts = (s as string).split(sep as string);
    return host.heap.alloc(new ArrayObj(parts));
  },
};

export const BUILTIN_IMPLS: readonly Impl[] = BUILTINS.map((name) => IMPLS[name]);
