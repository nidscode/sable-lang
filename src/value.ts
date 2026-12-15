import type { FunctionProto, StructDesc } from './bytecode.ts';
import type { Type } from './types.ts';

/**
 * Runtime values. Static typing means the VM never needs to inspect a tag to
 * decide what an operation means, so values are plain JS values:
 *
 *   int, float -> number        bool -> boolean        string -> string (immutable)
 *   void       -> null          array, struct, closure, upvalue -> heap objects
 *
 * Heap objects are owned by the Sable heap (see gc.ts), which decides when
 * they die. Each carries a `freed` flag so the VM can detect any access to an
 * object the collector has already reclaimed.
 */
export type Value = number | boolean | string | null | Obj;
export type Obj = ArrayObj | StructObj | ClosureObj | UpvalueObj;

export class ArrayObj {
  readonly kind = 'array';
  marked = false;
  freed = false;
  items: Value[];
  constructor(items: Value[]) {
    this.items = items;
  }
}

export class StructObj {
  readonly kind = 'struct';
  marked = false;
  freed = false;
  readonly desc: StructDesc;
  fields: Value[];
  constructor(desc: StructDesc, fields: Value[]) {
    this.desc = desc;
    this.fields = fields;
  }
}

export class ClosureObj {
  readonly kind = 'closure';
  marked = false;
  freed = false;
  readonly proto: FunctionProto;
  upvalues: UpvalueObj[];
  constructor(proto: FunctionProto, upvalues: UpvalueObj[]) {
    this.proto = proto;
    this.upvalues = upvalues;
  }
}

/**
 * A captured variable. While the variable's stack slot is live the upvalue is
 * "open" and reads/writes go to the stack; when the slot goes away the value
 * is copied in and the upvalue is "closed".
 */
export class UpvalueObj {
  readonly kind = 'upvalue';
  marked = false;
  freed = false;
  slot: number;
  open = true;
  closed: Value = null;
  constructor(slot: number) {
    this.slot = slot;
  }
}

export function isObj(v: Value | undefined): v is Obj {
  return typeof v === 'object' && v !== null;
}

/** Approximate size in bytes, used for heap accounting and GC pacing. */
export function sizeOf(o: Obj): number {
  switch (o.kind) {
    case 'array': return 32 + 8 * o.items.length;
    case 'struct': return 32 + 8 * o.fields.length;
    case 'closure': return 32 + 8 * o.upvalues.length;
    case 'upvalue': return 24;
  }
}

export function formatFloat(n: number): string {
  if (Number.isNaN(n)) return 'nan';
  if (n === Infinity) return 'inf';
  if (n === -Infinity) return '-inf';
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return n.toFixed(1);
  return String(n);
}

/**
 * Converts a value to text. The static type is needed because an int and a
 * float with the same numeric value look identical at runtime (3 vs 3.0).
 */
export function formatValue(v: Value, t: Type): string {
  return format(v, t, true, new Set());
}

function format(v: Value, t: Type, top: boolean, seen: Set<Obj>): string {
  switch (t.k) {
    case 'int': return String(v);
    case 'float': return formatFloat(v as number);
    case 'bool': return v ? 'true' : 'false';
    case 'string': return top ? (v as string) : JSON.stringify(v);
    case 'void': return 'void';
    case 'error': return '<error>';
    case 'fn': return `<fn ${(v as ClosureObj).proto.name}>`;
    case 'array': {
      const a = v as ArrayObj;
      if (seen.has(a)) return '[...]';
      seen.add(a);
      const s = `[${a.items.map((x) => format(x, t.elem, false, seen)).join(', ')}]`;
      seen.delete(a);
      return s;
    }
    case 'struct': {
      const o = v as StructObj;
      if (seen.has(o)) return `${t.info.name} {...}`;
      seen.add(o);
      const parts = t.info.fields.map((f, i) => `${f.name}: ${format(o.fields[i], f.ty, false, seen)}`);
      seen.delete(o);
      return parts.length ? `${t.info.name} { ${parts.join(', ')} }` : `${t.info.name} {}`;
    }
  }
}

/** Short, type-free rendering for VM traces. */
export function brief(v: Value | undefined): string {
  if (v === undefined) return '<uninit>';
  if (v === null) return 'void';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'object') {
    if (v.kind === 'closure') return `<fn ${v.proto.name}>`;
    if (v.kind === 'struct') return `<${v.desc.name}>`;
    return `<${v.kind}>`;
  }
  return String(v);
}
