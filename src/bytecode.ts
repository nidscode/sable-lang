import { BUILTINS } from './builtins.ts';
import type { SourceFile } from './span.ts';
import { type Type, show } from './types.ts';

/**
 * Instruction set of the Sable VM: a stack machine. Code is a flat array of
 * numbers; operands follow their opcode inline. Jump targets are absolute
 * code indices.
 *
 * Arithmetic is split by type (ADD_I vs ADD_F) because the checker already
 * knows the operand types; ints are 32-bit and wrap on overflow.
 */
export const Op = {
  CONST: 0,         // k            push constants[k]
  VOID: 1,          //              push void
  TRUE: 2,
  FALSE: 3,
  POP: 4,
  DUP: 5,           //              a -> a a
  DUP2: 6,          //              a b -> a b a b
  GET_LOCAL: 7,     // slot
  SET_LOCAL: 8,     // slot         pops the value
  GET_UPVAL: 9,     // index
  SET_UPVAL: 10,    // index        pops the value
  GET_GLOBAL: 11,   // index
  SET_GLOBAL: 12,   // index        pops the value
  ADD_I: 13,
  SUB_I: 14,
  MUL_I: 15,
  DIV_I: 16,
  MOD_I: 17,
  NEG_I: 18,
  ADD_F: 19,
  SUB_F: 20,
  MUL_F: 21,
  DIV_F: 22,
  MOD_F: 23,
  NEG_F: 24,
  CONCAT: 25,
  LT: 26,
  LE: 27,
  GT: 28,
  GE: 29,
  EQ: 30,
  NE: 31,
  NOT: 32,
  JUMP: 33,         // target
  JUMP_IF_FALSE: 34, // target     pops the condition
  AND_JUMP: 35,     // target       if top is false jump (keep it), else pop
  OR_JUMP: 36,      // target       if top is true jump (keep it), else pop
  CALL: 37,         // argc         callee and args on the stack
  CALL_BUILTIN: 38, // id argc
  CLOSURE: 39,      // k (isLocal index)*   k is a FunctionProto constant
  CLOSE_UPVAL: 40,  //              close the upvalue for the top slot, then pop
  RETURN: 41,
  ARRAY: 42,        // n            pop n values into a new array
  INDEX_GET: 43,    //              arr i -> arr[i]   (also strings)
  INDEX_SET: 44,    //              arr i v ->
  LEN: 45,          //              arr -> len        (also strings)
  STRUCT: 46,       // s n f1..fn   pop n values into fields f1..fn of a new struct s
  FIELD_GET: 47,    // field
  FIELD_SET: 48,    // field        obj v ->
  TO_STR: 49,       // t            format the top value using type table entry t
} as const;

export type OpCode = (typeof Op)[keyof typeof Op];

export const OP_NAMES: string[] = [];
for (const [name, code] of Object.entries(Op)) OP_NAMES[code] = name;

const ONE_OPERAND = new Set<number>([
  Op.CONST, Op.GET_LOCAL, Op.SET_LOCAL, Op.GET_UPVAL, Op.SET_UPVAL, Op.GET_GLOBAL, Op.SET_GLOBAL,
  Op.JUMP, Op.JUMP_IF_FALSE, Op.AND_JUMP, Op.OR_JUMP, Op.CALL, Op.ARRAY, Op.FIELD_GET, Op.FIELD_SET, Op.TO_STR,
]);

export type Constant = number | string | FunctionProto;

export interface UpvalueRef {
  /** True: captures a local slot of the enclosing function. False: re-captures one of its upvalues. */
  isLocal: boolean;
  index: number;
}

export class FunctionProto {
  readonly name: string;
  readonly arity: number;
  readonly code: number[] = [];
  /** Source offset of each code word, for error locations. */
  readonly offsets: number[] = [];
  readonly constants: Constant[] = [];
  readonly upvalues: UpvalueRef[] = [];

  constructor(name: string, arity: number) {
    this.name = name;
    this.arity = arity;
  }
}

export interface StructDesc {
  name: string;
  fields: string[];
}

export interface Program {
  script: FunctionProto;
  structs: StructDesc[];
  /** Types referenced by TO_STR. */
  types: Type[];
  globals: string[];
  file: SourceFile;
}

export function instrLength(proto: FunctionProto, ip: number): number {
  const op = proto.code[ip];
  if (op === Op.CLOSURE) return 2 + 2 * (proto.constants[proto.code[ip + 1]] as FunctionProto).upvalues.length;
  if (op === Op.STRUCT) return 3 + proto.code[ip + 2];
  if (op === Op.CALL_BUILTIN) return 3;
  return ONE_OPERAND.has(op) ? 2 : 1;
}

function constantText(c: Constant): string {
  if (c instanceof FunctionProto) return `<fn ${c.name}>`;
  return typeof c === 'string' ? JSON.stringify(c) : String(c);
}

/** One instruction, e.g. `0004    3  CONST           1        ; 42`. */
export function disassembleInstr(program: Program, proto: FunctionProto, ip: number): string {
  const code = proto.code;
  const op = code[ip];
  const name = OP_NAMES[op] ?? `?${op}`;
  const line = program.file.location(proto.offsets[ip] ?? 0).line;
  const head = `${String(ip).padStart(4, '0')} ${String(line).padStart(4)}  ${name.padEnd(14)}`;
  const a = code[ip + 1];
  switch (op) {
    case Op.CONST:
      return `${head} ${String(a).padEnd(8)} ; ${constantText(proto.constants[a])}`;
    case Op.GET_GLOBAL:
    case Op.SET_GLOBAL:
      return `${head} ${String(a).padEnd(8)} ; ${program.globals[a]}`;
    case Op.TO_STR:
      return `${head} ${String(a).padEnd(8)} ; ${show(program.types[a])}`;
    case Op.JUMP:
    case Op.JUMP_IF_FALSE:
    case Op.AND_JUMP:
    case Op.OR_JUMP:
      return `${head} -> ${String(a).padStart(4, '0')}`;
    case Op.CALL_BUILTIN:
      return `${head} ${String(a).padEnd(8)} ; ${BUILTINS[a]}/${code[ip + 2]}`;
    case Op.CLOSURE: {
      const fn = proto.constants[a] as FunctionProto;
      const ups = fn.upvalues.map((_, i) => {
        const isLocal = code[ip + 2 + 2 * i] === 1;
        return `${isLocal ? 'local' : 'upval'} ${code[ip + 3 + 2 * i]}`;
      });
      return `${head} ${String(a).padEnd(8)} ; <fn ${fn.name}>${ups.length ? ` captures [${ups.join(', ')}]` : ''}`;
    }
    case Op.STRUCT: {
      const n = code[ip + 2];
      const fields = code.slice(ip + 3, ip + 3 + n).map((f) => program.structs[a].fields[f]);
      return `${head} ${String(a).padEnd(8)} ; ${program.structs[a].name} { ${fields.join(', ')} }`;
    }
    default:
      return ONE_OPERAND.has(op) ? `${head} ${a}` : head;
  }
}

/** Human-readable listing of a program and every function nested in it. */
export function disassemble(program: Program): string {
  const out: string[] = [];
  const seen = new Set<FunctionProto>();
  const visit = (p: FunctionProto) => {
    if (seen.has(p)) return;
    seen.add(p);
    out.push(`== ${p.name} (arity ${p.arity}, ${p.upvalues.length} upvalues, ${p.code.length} words) ==`);
    for (let ip = 0; ip < p.code.length; ip += instrLength(p, ip)) out.push(disassembleInstr(program, p, ip));
    out.push('');
    for (const c of p.constants) if (c instanceof FunctionProto) visit(c);
  };
  visit(program.script);
  return out.join('\n');
}
