import type * as A from './ast.ts';
import { BUILTIN_IDS } from './builtins.ts';
import { type Constant, FunctionProto, Op, type Program, type StructDesc } from './bytecode.ts';
import type { SourceFile } from './span.ts';
import { type StructInfo, type Type, show } from './types.ts';

interface Local {
  name: string;
  depth: number;
  /** Captured by a closure: must be closed, not just popped, when it goes out of scope. */
  captured: boolean;
}

interface LoopContext {
  /** Scope depth outside the loop body; break/continue pop every local deeper than this. */
  depth: number;
  breaks: number[];
  continues: number[];
}

/** Per-function compilation state. Slot 0 of every frame holds the callee itself. */
class FnState {
  readonly proto: FunctionProto;
  readonly enclosing: FnState | null;
  readonly locals: Local[] = [{ name: '', depth: 0, captured: false }];
  readonly loops: LoopContext[] = [];
  depth = 0;

  constructor(proto: FunctionProto, enclosing: FnState | null) {
    this.proto = proto;
    this.enclosing = enclosing;
  }
}

/**
 * Compiles a type-checked module to bytecode in a single pass over the AST.
 * Locals live in stack slots resolved at compile time; variables captured by
 * closures become upvalues (open while their slot is live, closed after);
 * top-level names are globals indexed by slot.
 */
export function compileModule(mod: A.Module, structs: StructInfo[], file: SourceFile): Program {
  return new Compiler(structs, file).module(mod);
}

class Compiler {
  private st: FnState;
  private readonly file: SourceFile;
  private readonly globals = new Map<string, number>();
  private readonly globalNames: string[] = [];
  private readonly structs: StructDesc[];
  private readonly types: Type[] = [];
  private readonly typeIds = new Map<string, number>();
  /** Source offset attached to emitted code, for runtime error locations. */
  private pos = 0;

  constructor(structs: StructInfo[], file: SourceFile) {
    this.file = file;
    this.structs = structs.map((s) => ({ name: s.name, fields: s.fields.map((f) => f.name) }));
    this.st = new FnState(new FunctionProto('<script>', 0), null);
  }

  module(mod: A.Module): Program {
    for (const item of mod.items) {
      if (item.kind !== 'StructDecl' && !this.globals.has(item.name)) {
        this.globals.set(item.name, this.globalNames.length);
        this.globalNames.push(item.name);
      }
    }
    // Functions are hoisted: all closures exist before any global initializer runs.
    for (const item of mod.items) {
      if (item.kind === 'FnDecl') {
        this.pos = item.span.start;
        this.closure(item.lambda);
        this.emit(Op.SET_GLOBAL, this.globals.get(item.name)!);
      }
    }
    for (const item of mod.items) {
      if (item.kind === 'Let') {
        this.pos = item.span.start;
        this.expr(item.init);
        this.emit(Op.SET_GLOBAL, this.globals.get(item.name)!);
      }
    }
    const main = mod.items.find((i): i is A.FnDecl => i.kind === 'FnDecl' && i.name === 'main');
    if (main) {
      this.pos = main.span.start;
      this.emit(Op.GET_GLOBAL, this.globals.get('main')!);
      this.emit(Op.CALL, 0);
      this.emit(Op.POP);
    }
    this.emit(Op.VOID);
    this.emit(Op.RETURN);
    return { script: this.st.proto, structs: this.structs, types: this.types, globals: this.globalNames, file: this.file };
  }

  // ------------------------------------------------------------ emission

  private emit(...words: number[]): number {
    const p = this.st.proto;
    for (const w of words) {
      p.code.push(w);
      p.offsets.push(this.pos);
    }
    return p.code.length - words.length;
  }

  private here(): number {
    return this.st.proto.code.length;
  }

  /** Emits a jump with a placeholder target; returns the operand's index for patching. */
  private jump(op: number): number {
    this.emit(op, -1);
    return this.here() - 1;
  }

  private patch(at: number, target = this.here()): void {
    this.st.proto.code[at] = target;
  }

  private constant(c: Constant): number {
    const pool = this.st.proto.constants;
    if (!(c instanceof FunctionProto)) {
      const i = pool.findIndex((x) => Object.is(x, c));
      if (i >= 0) return i;
    }
    pool.push(c);
    return pool.length - 1;
  }

  private typeId(t: Type): number {
    const key = show(t);
    let id = this.typeIds.get(key);
    if (id === undefined) {
      id = this.types.length;
      this.types.push(t);
      this.typeIds.set(key, id);
    }
    return id;
  }

  // ------------------------------------------------------------ scopes & variables

  private beginScope(): void {
    this.st.depth++;
  }

  private endScope(): void {
    const st = this.st;
    st.depth--;
    while (st.locals.length > 1 && st.locals[st.locals.length - 1].depth > st.depth) {
      this.emit(st.locals.pop()!.captured ? Op.CLOSE_UPVAL : Op.POP);
    }
  }

  /** Emits pops for locals deeper than `depth` without forgetting them (for break/continue). */
  private discardLocalsAbove(depth: number): void {
    const locals = this.st.locals;
    for (let i = locals.length - 1; i > 0 && locals[i].depth > depth; i--) {
      this.emit(locals[i].captured ? Op.CLOSE_UPVAL : Op.POP);
    }
  }

  /** Declares the value on top of the stack as a new local; returns its slot. */
  private addLocal(name: string): number {
    this.st.locals.push({ name, depth: this.st.depth, captured: false });
    return this.st.locals.length - 1;
  }

  private resolveLocal(st: FnState, name: string): number {
    for (let i = st.locals.length - 1; i > 0; i--) if (st.locals[i].name === name) return i;
    return -1;
  }

  private resolveUpvalue(st: FnState, name: string): number {
    if (!st.enclosing) return -1;
    const local = this.resolveLocal(st.enclosing, name);
    if (local >= 0) {
      st.enclosing.locals[local].captured = true;
      return this.addUpvalue(st, true, local);
    }
    const up = this.resolveUpvalue(st.enclosing, name);
    return up >= 0 ? this.addUpvalue(st, false, up) : -1;
  }

  private addUpvalue(st: FnState, isLocal: boolean, index: number): number {
    const ups = st.proto.upvalues;
    const existing = ups.findIndex((u) => u.isLocal === isLocal && u.index === index);
    if (existing >= 0) return existing;
    ups.push({ isLocal, index });
    return ups.length - 1;
  }

  private load(name: string): void {
    const local = this.resolveLocal(this.st, name);
    if (local >= 0) return void this.emit(Op.GET_LOCAL, local);
    const up = this.resolveUpvalue(this.st, name);
    if (up >= 0) return void this.emit(Op.GET_UPVAL, up);
    this.emit(Op.GET_GLOBAL, this.global(name));
  }

  private store(name: string): void {
    const local = this.resolveLocal(this.st, name);
    if (local >= 0) return void this.emit(Op.SET_LOCAL, local);
    const up = this.resolveUpvalue(this.st, name);
    if (up >= 0) return void this.emit(Op.SET_UPVAL, up);
    this.emit(Op.SET_GLOBAL, this.global(name));
  }

  private global(name: string): number {
    const slot = this.globals.get(name);
    if (slot === undefined) throw new Error(`internal error: unresolved name '${name}' reached the compiler`);
    return slot;
  }

  // ------------------------------------------------------------ functions

  private closure(lam: A.Lambda): void {
    const at = this.pos;
    const st = new FnState(new FunctionProto(lam.name, lam.params.length), this.st);
    this.st = st;
    st.depth = 1;
    for (const p of lam.params) this.addLocal(p.name);
    this.block(lam.body);
    // Implicit `return;` at the closing brace (unreachable for non-void functions).
    this.pos = Math.max(lam.body.span.end - 1, lam.body.span.start);
    this.emit(Op.VOID);
    this.emit(Op.RETURN);
    this.st = st.enclosing!;
    this.pos = at;
    const k = this.constant(st.proto);
    this.emit(Op.CLOSURE, k, ...st.proto.upvalues.flatMap((u) => [u.isLocal ? 1 : 0, u.index]));
  }

  // ------------------------------------------------------------ statements

  private block(b: A.Block): void {
    this.beginScope();
    for (const s of b.stmts) this.stmt(s);
    this.endScope();
  }

  private stmt(s: A.Stmt): void {
    this.pos = s.span.start;
    switch (s.kind) {
      case 'Block':
        this.block(s);
        break;
      case 'Let':
        this.expr(s.init);
        this.addLocal(s.name);
        break;
      case 'FnDecl':
        // Declared before the body is compiled, so the function can call itself.
        this.addLocal(s.name);
        this.closure(s.lambda);
        break;
      case 'ExprStmt':
        this.expr(s.expr);
        this.emit(Op.POP);
        break;
      case 'Assign':
        this.assign(s);
        break;
      case 'If':
        this.ifStmt(s);
        break;
      case 'While': {
        const top = this.here();
        this.expr(s.cond);
        const exit = this.jump(Op.JUMP_IF_FALSE);
        const loop = this.beginLoop();
        this.block(s.body);
        this.emit(Op.JUMP, top);
        this.patch(exit);
        this.endLoop(loop, top, this.here());
        break;
      }
      case 'ForRange':
        this.forRange(s);
        break;
      case 'ForEach':
        this.forEach(s);
        break;
      case 'Return':
        if (s.value) this.expr(s.value);
        else this.emit(Op.VOID);
        this.emit(Op.RETURN);
        break;
      case 'Break':
      case 'Continue': {
        const loop = this.st.loops[this.st.loops.length - 1];
        this.discardLocalsAbove(loop.depth);
        (s.kind === 'Break' ? loop.breaks : loop.continues).push(this.jump(Op.JUMP));
        break;
      }
    }
  }

  private beginLoop(): LoopContext {
    const loop: LoopContext = { depth: this.st.depth, breaks: [], continues: [] };
    this.st.loops.push(loop);
    return loop;
  }

  private endLoop(loop: LoopContext, continueTarget: number, breakTarget: number): void {
    this.st.loops.pop();
    for (const j of loop.continues) this.patch(j, continueTarget);
    for (const j of loop.breaks) this.patch(j, breakTarget);
  }

  private ifStmt(s: A.IfStmt): void {
    this.expr(s.cond);
    const skipThen = this.jump(Op.JUMP_IF_FALSE);
    this.block(s.then);
    if (!s.else) {
      this.patch(skipThen);
      return;
    }
    const skipElse = this.jump(Op.JUMP);
    this.patch(skipThen);
    if (s.else.kind === 'If') this.ifStmt(s.else);
    else this.block(s.else);
    this.patch(skipElse);
  }

  /**
   * for x in a..b { body }  compiles as
   *
   *   $i = a; $end = b
   *   top:  if !($i < $end) goto exit
   *         { x = $i; body }          (fresh x per iteration, so closures capture each value)
   *   cont: $i = $i + 1; goto top
   *   exit:
   */
  private forRange(s: A.ForRangeStmt): void {
    this.beginScope();
    this.expr(s.start);
    const i = this.addLocal('$i');
    this.expr(s.end);
    const end = this.addLocal('$end');
    const top = this.here();
    this.emit(Op.GET_LOCAL, i, Op.GET_LOCAL, end, s.inclusive ? Op.LE : Op.LT);
    const exit = this.jump(Op.JUMP_IF_FALSE);
    const loop = this.beginLoop();
    this.beginScope();
    this.emit(Op.GET_LOCAL, i);
    this.addLocal(s.name);
    for (const stmt of s.body.stmts) this.stmt(stmt);
    this.endScope();
    const cont = this.here();
    this.pos = s.span.start;
    this.emit(Op.GET_LOCAL, i, Op.CONST, this.constant(1), Op.ADD_I, Op.SET_LOCAL, i, Op.JUMP, top);
    this.patch(exit);
    this.endLoop(loop, cont, this.here());
    this.endScope();
  }

  /** for x in seq { body }: like forRange, over indices 0..len(seq) re-read each iteration. */
  private forEach(s: A.ForEachStmt): void {
    this.beginScope();
    this.expr(s.iterable);
    const seq = this.addLocal('$seq');
    this.emit(Op.CONST, this.constant(0));
    const i = this.addLocal('$idx');
    const top = this.here();
    this.emit(Op.GET_LOCAL, i, Op.GET_LOCAL, seq, Op.LEN, Op.LT);
    const exit = this.jump(Op.JUMP_IF_FALSE);
    const loop = this.beginLoop();
    this.beginScope();
    this.emit(Op.GET_LOCAL, seq, Op.GET_LOCAL, i, Op.INDEX_GET);
    this.addLocal(s.name);
    for (const stmt of s.body.stmts) this.stmt(stmt);
    this.endScope();
    const cont = this.here();
    this.pos = s.span.start;
    this.emit(Op.GET_LOCAL, i, Op.CONST, this.constant(1), Op.ADD_I, Op.SET_LOCAL, i, Op.JUMP, top);
    this.patch(exit);
    this.endLoop(loop, cont, this.here());
    this.endScope();
  }

  private assign(s: A.AssignStmt): void {
    const t = s.target;
    const op = s.op === '=' ? null : (s.op[0] as A.BinOp);
    const ty = t.ty!;
    if (t.kind === 'Ident') {
      if (op) this.load(t.name);
      this.expr(s.value);
      if (op) this.arith(op, ty);
      this.store(t.name);
    } else if (t.kind === 'Field') {
      this.expr(t.object);
      if (op) this.emit(Op.DUP, Op.FIELD_GET, t.index!);
      this.expr(s.value);
      if (op) this.arith(op, ty);
      this.pos = s.span.start;
      this.emit(Op.FIELD_SET, t.index!);
    } else if (t.kind === 'Index') {
      this.expr(t.object);
      this.expr(t.index);
      if (op) this.emit(Op.DUP2, Op.INDEX_GET);
      this.expr(s.value);
      if (op) this.arith(op, ty);
      this.pos = s.span.start;
      this.emit(Op.INDEX_SET);
    }
  }

  private arith(op: A.BinOp, ty: Type): void {
    const float = ty.k === 'float';
    switch (op) {
      case '+':
        this.emit(ty.k === 'string' ? Op.CONCAT : float ? Op.ADD_F : Op.ADD_I);
        break;
      case '-': this.emit(float ? Op.SUB_F : Op.SUB_I); break;
      case '*': this.emit(float ? Op.MUL_F : Op.MUL_I); break;
      case '/': this.emit(float ? Op.DIV_F : Op.DIV_I); break;
      case '%': this.emit(float ? Op.MOD_F : Op.MOD_I); break;
      default: throw new Error(`internal error: '${op}' is not arithmetic`);
    }
  }

  // ------------------------------------------------------------ expressions

  private expr(e: A.Expr): void {
    const saved = this.pos;
    this.pos = e.span.start;
    switch (e.kind) {
      case 'Int':
      case 'Float':
      case 'String':
        this.emit(Op.CONST, this.constant(e.value));
        break;
      case 'Bool':
        this.emit(e.value ? Op.TRUE : Op.FALSE);
        break;
      case 'Ident':
        this.load(e.name);
        break;
      case 'Unary':
        this.expr(e.operand);
        this.emit(e.op === '!' ? Op.NOT : e.operand.ty!.k === 'float' ? Op.NEG_F : Op.NEG_I);
        break;
      case 'Binary':
        this.binary(e);
        break;
      case 'Call':
        this.call(e);
        break;
      case 'Field':
        this.expr(e.object);
        this.emit(Op.FIELD_GET, e.index!);
        break;
      case 'Index':
        this.expr(e.object);
        this.expr(e.index);
        this.pos = e.span.start;
        this.emit(Op.INDEX_GET);
        break;
      case 'Array':
        for (const el of e.elements) this.expr(el);
        this.emit(Op.ARRAY, e.elements.length);
        break;
      case 'StructLit':
        // Fields are evaluated in source order, then placed by index.
        for (const f of e.fields) this.expr(f.value);
        this.emit(Op.STRUCT, e.info!.index, e.fields.length, ...e.fields.map((f) => f.index!));
        break;
      case 'Lambda':
        this.closure(e);
        break;
    }
    this.pos = saved;
  }

  private binary(e: A.Binary): void {
    if (e.op === '&&' || e.op === '||') {
      this.expr(e.left);
      const skip = this.jump(e.op === '&&' ? Op.AND_JUMP : Op.OR_JUMP);
      this.expr(e.right);
      this.patch(skip);
      return;
    }
    this.expr(e.left);
    this.expr(e.right);
    this.pos = e.opSpan.start;
    switch (e.op) {
      case '==': this.emit(Op.EQ); break;
      case '!=': this.emit(Op.NE); break;
      case '<': this.emit(Op.LT); break;
      case '<=': this.emit(Op.LE); break;
      case '>': this.emit(Op.GT); break;
      case '>=': this.emit(Op.GE); break;
      default: this.arith(e.op, e.left.ty!);
    }
  }

  private call(e: A.Call): void {
    if (e.builtin) {
      const name = e.builtin;
      if (name === 'len') {
        this.expr(e.args[0]);
        this.emit(Op.LEN);
        return;
      }
      if (name === 'str') {
        this.expr(e.args[0]);
        this.emit(Op.TO_STR, this.typeId(e.args[0].ty!));
        return;
      }
      for (const a of e.args) {
        this.expr(a);
        if (name === 'print') this.emit(Op.TO_STR, this.typeId(a.ty!));
      }
      this.pos = e.span.start;
      this.emit(Op.CALL_BUILTIN, BUILTIN_IDS.get(name)!, e.args.length);
      return;
    }
    this.expr(e.callee);
    for (const a of e.args) this.expr(a);
    this.pos = e.span.start;
    this.emit(Op.CALL, e.args.length);
  }
}
