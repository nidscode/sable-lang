import { BUILTIN_IMPLS, BuiltinError, type BuiltinHost } from './builtins.ts';
import { type FunctionProto, Op, type Program, disassembleInstr } from './bytecode.ts';
import { Heap, type HeapOptions } from './gc.ts';
import { ArrayObj, ClosureObj, type Obj, StructObj, UpvalueObj, type Value, brief, formatValue } from './value.ts';

interface Frame {
  closure: ClosureObj;
  /** Saved instruction pointer (only up to date while the frame is not running). */
  ip: number;
  /** Stack index of slot 0 (the callee). */
  base: number;
}

export interface TraceFrame {
  name: string;
  line: number;
  col: number;
}

export class RuntimeError extends Error {
  readonly frames: TraceFrame[];
  constructor(message: string, frames: TraceFrame[]) {
    super(message);
    this.name = 'RuntimeError';
    this.frames = frames;
  }
}

export function formatRuntimeError(e: RuntimeError, fileName: string): string {
  const lines = [`runtime error: ${e.message}`];
  for (const f of e.frames) lines.push(`    at ${f.name} (${fileName}:${f.line}:${f.col})`);
  return lines.join('\n');
}

export interface VMOptions {
  write?: (line: string) => void;
  gcStress?: boolean;
  gcThreshold?: number;
  /** Abort after this many instructions (0 = unlimited). */
  maxSteps?: number;
  /** Maximum call depth before "stack overflow" (default 10000). */
  maxFrames?: number;
  trace?: (line: string) => void;
  seed?: number;
}

/**
 * A stack-based bytecode interpreter. Hot state (ip, sp, the current frame's
 * code) lives in locals inside `execute`; it is written back to `this` before
 * anything that can observe it: calls, allocations (a GC scans the stack up to
 * `this.sp`) and errors.
 */
export class VM implements BuiltinHost {
  readonly heap: Heap;
  steps = 0;
  private readonly program: Program;
  private readonly stack: Value[] = [];
  private sp = 0;
  private readonly frames: Frame[] = [];
  /** `undefined` marks a global whose initializer has not run yet. */
  private readonly globals: (Value | undefined)[];
  private readonly openUpvalues = new Map<number, UpvalueObj>();
  private readonly writeLine: (line: string) => void;
  private readonly maxSteps: number;
  private readonly maxFrames: number;
  private readonly traceFn: ((line: string) => void) | null;
  private rng: number;

  constructor(program: Program, opts: VMOptions = {}) {
    this.program = program;
    const heapOpts: HeapOptions = { stress: opts.gcStress };
    if (opts.gcThreshold !== undefined) heapOpts.threshold = opts.gcThreshold;
    this.heap = new Heap(heapOpts);
    this.heap.roots = (mark) => this.markRoots(mark);
    this.globals = new Array(program.globals.length).fill(undefined);
    this.writeLine = opts.write ?? ((line) => console.log(line));
    this.maxSteps = opts.maxSteps ?? 0;
    this.maxFrames = opts.maxFrames ?? 10000;
    this.traceFn = opts.trace ?? null;
    this.rng = (opts.seed ?? 0x2545f491) >>> 0 || 1;
  }

  write(line: string): void {
    this.writeLine(line);
  }

  /** xorshift32: deterministic, so programs using random() are reproducible. */
  random(): number {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return this.rng / 4294967296;
  }

  run(): void {
    const script = this.heap.alloc(new ClosureObj(this.program.script, []));
    this.stack[this.sp++] = script;
    this.frames.push({ closure: script, ip: 0, base: 0 });
    this.execute();
  }

  private markRoots(mark: (v: Value | undefined) => void): void {
    for (let i = 0; i < this.sp; i++) mark(this.stack[i]);
    for (const f of this.frames) mark(f.closure);
    for (const g of this.globals) mark(g);
    for (const u of this.openUpvalues.values()) mark(u);
  }

  private capture(slot: number): UpvalueObj {
    const existing = this.openUpvalues.get(slot);
    if (existing) return existing;
    const uv = this.heap.alloc(new UpvalueObj(slot));
    this.openUpvalues.set(slot, uv);
    return uv;
  }

  private closeUpvalues(fromSlot: number): void {
    for (const [slot, uv] of this.openUpvalues) {
      if (slot >= fromSlot) {
        uv.closed = this.stack[slot];
        uv.open = false;
        this.openUpvalues.delete(slot);
      }
    }
  }

  private error(frame: Frame, ip: number, sp: number, message: string): RuntimeError {
    frame.ip = ip;
    this.sp = sp;
    const trace: TraceFrame[] = [];
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i];
      const p = f.closure.proto;
      const loc = this.program.file.location(p.offsets[Math.max(0, f.ip - 1)] ?? 0);
      trace.push({ name: p.name, line: loc.line, col: loc.col });
    }
    return new RuntimeError(message, trace);
  }

  private live<T extends Obj>(o: T): T {
    if (o.freed) throw new Error(`internal error: use of a ${o.kind} freed by the garbage collector`);
    return o;
  }

  private execute(): void {
    const stack = this.stack;
    const globals = this.globals;
    const heap = this.heap;
    const program = this.program;
    const maxSteps = this.maxSteps;
    const tracing = this.traceFn !== null;
    let frame = this.frames[this.frames.length - 1];
    let proto: FunctionProto = frame.closure.proto;
    let code = proto.code;
    let consts = proto.constants;
    let base = frame.base;
    let ip = frame.ip;
    let sp = this.sp;
    let steps = this.steps;

    for (;;) {
      if (++steps > maxSteps && maxSteps > 0) {
        this.steps = steps;
        throw this.error(frame, ip, sp, `step limit of ${maxSteps} instructions exceeded`);
      }
      if (tracing) {
        const slots: string[] = [];
        for (let i = base; i < sp; i++) slots.push(brief(stack[i]));
        this.traceFn!(`${disassembleInstr(program, proto, ip).padEnd(56)} [${slots.join(', ')}]`);
      }
      const op = code[ip++];
      switch (op) {
        case Op.CONST: stack[sp++] = consts[code[ip++]] as Value; break;
        case Op.VOID: stack[sp++] = null; break;
        case Op.TRUE: stack[sp++] = true; break;
        case Op.FALSE: stack[sp++] = false; break;
        case Op.POP: sp--; break;
        case Op.DUP: stack[sp] = stack[sp - 1]; sp++; break;
        case Op.DUP2:
          stack[sp] = stack[sp - 2];
          stack[sp + 1] = stack[sp - 1];
          sp += 2;
          break;

        case Op.GET_LOCAL: stack[sp++] = stack[base + code[ip++]]; break;
        case Op.SET_LOCAL: stack[base + code[ip++]] = stack[--sp]; break;
        case Op.GET_UPVAL: {
          const uv = frame.closure.upvalues[code[ip++]];
          stack[sp++] = uv.open ? stack[uv.slot] : uv.closed;
          break;
        }
        case Op.SET_UPVAL: {
          const uv = frame.closure.upvalues[code[ip++]];
          const v = stack[--sp];
          if (uv.open) stack[uv.slot] = v;
          else uv.closed = v;
          break;
        }
        case Op.GET_GLOBAL: {
          const index = code[ip++];
          const v = globals[index];
          if (v === undefined) {
            throw this.error(frame, ip, sp, `global '${program.globals[index]}' was used before it was initialized`);
          }
          stack[sp++] = v;
          break;
        }
        case Op.SET_GLOBAL: globals[code[ip++]] = stack[--sp]; break;

        case Op.ADD_I: { const b = stack[--sp] as number; stack[sp - 1] = ((stack[sp - 1] as number) + b) | 0; break; }
        case Op.SUB_I: { const b = stack[--sp] as number; stack[sp - 1] = ((stack[sp - 1] as number) - b) | 0; break; }
        case Op.MUL_I: { const b = stack[--sp] as number; stack[sp - 1] = Math.imul(stack[sp - 1] as number, b); break; }
        case Op.DIV_I: {
          const b = stack[--sp] as number;
          if (b === 0) throw this.error(frame, ip, sp, 'integer division by zero');
          stack[sp - 1] = ((stack[sp - 1] as number) / b) | 0;
          break;
        }
        case Op.MOD_I: {
          const b = stack[--sp] as number;
          if (b === 0) throw this.error(frame, ip, sp, 'integer modulo by zero');
          stack[sp - 1] = ((stack[sp - 1] as number) % b) | 0;
          break;
        }
        case Op.NEG_I: stack[sp - 1] = -(stack[sp - 1] as number) | 0; break;
        case Op.ADD_F: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) + b; break; }
        case Op.SUB_F: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) - b; break; }
        case Op.MUL_F: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) * b; break; }
        case Op.DIV_F: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) / b; break; }
        case Op.MOD_F: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) % b; break; }
        case Op.NEG_F: stack[sp - 1] = -(stack[sp - 1] as number); break;
        case Op.CONCAT: { const b = stack[--sp] as string; stack[sp - 1] = (stack[sp - 1] as string) + b; break; }

        // Comparisons work on ints, floats and strings alike.
        case Op.LT: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) < b; break; }
        case Op.LE: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) <= b; break; }
        case Op.GT: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) > b; break; }
        case Op.GE: { const b = stack[--sp] as number; stack[sp - 1] = (stack[sp - 1] as number) >= b; break; }
        // Strings compare by value, heap objects by identity.
        case Op.EQ: { const b = stack[--sp]; stack[sp - 1] = stack[sp - 1] === b; break; }
        case Op.NE: { const b = stack[--sp]; stack[sp - 1] = stack[sp - 1] !== b; break; }
        case Op.NOT: stack[sp - 1] = !stack[sp - 1]; break;

        case Op.JUMP: ip = code[ip]; break;
        case Op.JUMP_IF_FALSE: {
          const target = code[ip++];
          if (stack[--sp] === false) ip = target;
          break;
        }
        case Op.AND_JUMP: {
          const target = code[ip++];
          if (stack[sp - 1] === false) ip = target;
          else sp--;
          break;
        }
        case Op.OR_JUMP: {
          const target = code[ip++];
          if (stack[sp - 1] === true) ip = target;
          else sp--;
          break;
        }

        case Op.CALL: {
          const argc = code[ip++];
          const callee = this.live(stack[sp - argc - 1] as ClosureObj);
          if (this.frames.length >= this.maxFrames) {
            throw this.error(frame, ip, sp, `stack overflow (more than ${this.maxFrames} nested calls)`);
          }
          frame.ip = ip;
          frame = { closure: callee, ip: 0, base: sp - argc - 1 };
          this.frames.push(frame);
          proto = callee.proto;
          code = proto.code;
          consts = proto.constants;
          base = frame.base;
          ip = 0;
          break;
        }
        case Op.CALL_BUILTIN: {
          const id = code[ip++];
          const argc = code[ip++];
          const args = stack.slice(sp - argc, sp);
          frame.ip = ip;
          this.sp = sp; // arguments stay on the stack (rooted) while the builtin runs
          let result: Value;
          try {
            result = BUILTIN_IMPLS[id](this, args);
          } catch (e) {
            if (e instanceof BuiltinError) throw this.error(frame, ip, sp, e.message);
            throw e;
          }
          sp -= argc;
          stack[sp++] = result;
          break;
        }
        case Op.CLOSURE: {
          const fn = consts[code[ip++]] as FunctionProto;
          const n = fn.upvalues.length;
          this.sp = sp;
          const closure = heap.alloc(new ClosureObj(fn, new Array<UpvalueObj>(n)));
          stack[sp++] = closure;
          this.sp = sp; // root the closure before capturing (capture can allocate)
          for (let i = 0; i < n; i++) {
            const isLocal = code[ip++];
            const index = code[ip++];
            closure.upvalues[i] = isLocal ? this.capture(base + index) : frame.closure.upvalues[index];
          }
          break;
        }
        case Op.CLOSE_UPVAL:
          this.closeUpvalues(sp - 1);
          sp--;
          break;
        case Op.RETURN: {
          const result = stack[--sp];
          if (this.openUpvalues.size > 0) this.closeUpvalues(base);
          this.frames.pop();
          if (this.frames.length === 0) {
            this.sp = 0;
            this.steps = steps;
            return;
          }
          sp = base;
          stack[sp++] = result;
          frame = this.frames[this.frames.length - 1];
          proto = frame.closure.proto;
          code = proto.code;
          consts = proto.constants;
          base = frame.base;
          ip = frame.ip;
          break;
        }

        case Op.ARRAY: {
          const n = code[ip++];
          const items = stack.slice(sp - n, sp);
          this.sp = sp; // items stay rooted on the stack during allocation
          const arr = heap.alloc(new ArrayObj(items));
          sp -= n;
          stack[sp++] = arr;
          break;
        }
        case Op.INDEX_GET: {
          const i = stack[--sp] as number;
          const target = stack[sp - 1];
          if (typeof target === 'string') {
            if (i < 0 || i >= target.length) {
              throw this.error(frame, ip, sp, `string index ${i} out of bounds (length ${target.length})`);
            }
            stack[sp - 1] = target[i];
          } else {
            const items = this.live(target as ArrayObj).items;
            if (i < 0 || i >= items.length) {
              throw this.error(frame, ip, sp, `array index ${i} out of bounds (length ${items.length})`);
            }
            stack[sp - 1] = items[i];
          }
          break;
        }
        case Op.INDEX_SET: {
          const v = stack[--sp];
          const i = stack[--sp] as number;
          const items = this.live(stack[--sp] as ArrayObj).items;
          if (i < 0 || i >= items.length) {
            throw this.error(frame, ip, sp, `array index ${i} out of bounds (length ${items.length})`);
          }
          items[i] = v;
          break;
        }
        case Op.LEN: {
          const t = stack[sp - 1];
          stack[sp - 1] = typeof t === 'string' ? t.length : this.live(t as ArrayObj).items.length;
          break;
        }
        case Op.STRUCT: {
          const desc = program.structs[code[ip++]];
          const n = code[ip++];
          const fields: Value[] = new Array(desc.fields.length);
          for (let i = 0; i < n; i++) fields[code[ip + i]] = stack[sp - n + i];
          ip += n;
          this.sp = sp;
          const obj = heap.alloc(new StructObj(desc, fields));
          sp -= n;
          stack[sp++] = obj;
          break;
        }
        case Op.FIELD_GET: {
          const index = code[ip++];
          stack[sp - 1] = this.live(stack[sp - 1] as StructObj).fields[index];
          break;
        }
        case Op.FIELD_SET: {
          const index = code[ip++];
          const v = stack[--sp];
          this.live(stack[--sp] as StructObj).fields[index] = v;
          break;
        }
        case Op.TO_STR:
          stack[sp - 1] = formatValue(stack[sp - 1], program.types[code[ip++]]);
          break;

        default:
          throw this.error(frame, ip, sp, `internal error: unknown opcode ${op}`);
      }
    }
  }
}
