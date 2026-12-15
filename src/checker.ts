import type * as A from './ast.ts';
import { BUILTIN_IDS } from './builtins.ts';
import { type Diagnostic, error, warning } from './diagnostics.ts';
import type { Span } from './span.ts';
import {
  BOOL, ERROR, FLOAT, INT, STRING, VOID,
  type StructInfo, type Type, arrayOf, fnType, isNumeric, show, typeEq,
} from './types.ts';

type VarKind = 'local' | 'param' | 'global' | 'fn';

interface VarInfo {
  name: string;
  ty: Type;
  mutable: boolean;
  span: Span;
  kind: VarKind;
  used: boolean;
}

class Scope {
  readonly vars = new Map<string, VarInfo>();
  readonly parent: Scope | null;

  constructor(parent: Scope | null) {
    this.parent = parent;
  }

  lookup(name: string): VarInfo | undefined {
    for (let s: Scope | null = this; s; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
    }
    return undefined;
  }

  *names(): Iterable<string> {
    for (let s: Scope | null = this; s; s = s.parent) yield* s.vars.keys();
  }
}

interface FnContext {
  ret: Type;
  loopDepth: number;
}

const PRIMITIVES: Record<string, Type> = { int: INT, float: FLOAT, bool: BOOL, string: STRING, void: VOID };
const COMPARISONS = new Set(['==', '!=', '<', '<=', '>', '>=']);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

function suggest(name: string, candidates: Iterable<string>): string[] {
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c.startsWith('$')) continue;
    const d = editDistance(name, c);
    if (d < bestDist) {
      best = c;
      bestDist = d;
    }
  }
  const limit = name.length <= 3 ? 1 : 2;
  return best !== null && bestDist <= limit ? [`did you mean '${best}'?`] : [];
}

/** True if executing `s` always ends in a `return` (or never finishes). */
export function alwaysReturns(s: A.Stmt): boolean {
  switch (s.kind) {
    case 'Return':
      return true;
    case 'Block':
      return s.stmts.some(alwaysReturns);
    case 'If':
      return s.else !== null && alwaysReturns(s.then) && alwaysReturns(s.else);
    case 'While':
      return s.cond.kind === 'Bool' && s.cond.value && !breaksOut(s.body);
    default:
      return false;
  }
}

/** True if `s` contains a `break` that targets the loop enclosing `s`. */
function breaksOut(s: A.Stmt): boolean {
  switch (s.kind) {
    case 'Break':
      return true;
    case 'Block':
      return s.stmts.some(breaksOut);
    case 'If':
      return breaksOut(s.then) || (s.else !== null && breaksOut(s.else));
    default:
      // Nested loops own their breaks; lambdas are expressions and cannot break.
      return false;
  }
}

/**
 * Resolves names and types, annotates the AST (`ty`, `builtin`, field indices)
 * for the compiler, and reports every error it finds rather than stopping at
 * the first. Typing is bidirectional: an expected type flows into literals,
 * so `let xs: [int] = [];` works without inference variables.
 */
export class Checker {
  readonly structs = new Map<string, StructInfo>();
  readonly structList: StructInfo[] = [];
  private readonly globals = new Scope(null);
  private scope: Scope = this.globals;
  private fn: FnContext | null = null;
  private readonly diags: Diagnostic[];

  constructor(diags: Diagnostic[]) {
    this.diags = diags;
  }

  private err(message: string, span: Span, ...notes: string[]): void {
    this.diags.push(error(message, span, ...notes));
  }

  private warn(message: string, span: Span, ...notes: string[]): void {
    this.diags.push(warning(message, span, ...notes));
  }

  // ------------------------------------------------------------ program

  checkModule(mod: A.Module): void {
    const structDecls = mod.items.filter((i): i is A.StructDecl => i.kind === 'StructDecl');
    const fnDecls = mod.items.filter((i): i is A.FnDecl => i.kind === 'FnDecl');

    // 1. Struct names first, so fields may refer to any struct.
    for (const d of structDecls) {
      if (d.name in PRIMITIVES) {
        this.err(`'${d.name}' is a built-in type and cannot be redefined`, d.nameSpan);
        continue;
      }
      if (this.structs.has(d.name)) {
        this.err(`struct '${d.name}' is already defined`, d.nameSpan);
        continue;
      }
      const info: StructInfo = { name: d.name, index: this.structList.length, fields: [], span: d.nameSpan };
      this.structs.set(d.name, info);
      this.structList.push(info);
    }
    for (const d of structDecls) {
      const info = this.structs.get(d.name);
      if (!info || info.span !== d.nameSpan) continue;
      for (const f of d.fields) {
        if (info.fields.some((g) => g.name === f.name)) {
          this.err(`field '${f.name}' is declared twice in struct '${d.name}'`, f.nameSpan);
          continue;
        }
        const ty = this.resolveType(f.type);
        if (ty.k === 'void') this.err('a field cannot have type void', f.type.span);
        info.fields.push({ name: f.name, ty, span: f.nameSpan });
      }
    }

    // 2. Function signatures, so functions can call each other in any order.
    for (const d of fnDecls) {
      if (BUILTIN_IDS.has(d.name)) {
        this.err(`'${d.name}' is a builtin function and cannot be redefined`, d.nameSpan);
        continue;
      }
      this.declareVar(d.name, { ty: this.signature(d.lambda), mutable: false, span: d.nameSpan, kind: 'fn' });
    }

    // 3. Globals, in source order: an initializer sees only earlier globals.
    for (const item of mod.items) {
      if (item.kind === 'Let') {
        if (BUILTIN_IDS.has(item.name)) {
          this.err(`'${item.name}' is a builtin function and cannot be redefined`, item.nameSpan);
        }
        this.checkLet(item, true);
      }
    }

    // 4. Function bodies, which see every global.
    for (const d of fnDecls) this.checkBody(d.lambda, d.lambda.ty ?? this.signature(d.lambda));

    const main = this.globals.vars.get('main');
    if (main && main.kind === 'fn' && main.ty.k === 'fn' && (main.ty.params.length > 0 || main.ty.ret.k !== 'void')) {
      this.err("'main' must take no parameters and return nothing", main.span, 'declare it as `fn main() { ... }`');
    }
  }

  // ------------------------------------------------------------ declarations

  private declareVar(name: string, v: Omit<VarInfo, 'name' | 'used'>): VarInfo {
    if (this.scope.vars.has(name)) {
      const where = this.scope === this.globals ? 'at top level' : 'in this scope';
      this.err(`'${name}' is already declared ${where}`, v.span,
        this.scope === this.globals ? 'top-level names must be unique' : 'shadowing is allowed in a nested block, not in the same one');
    }
    const info: VarInfo = { name, used: false, ...v };
    this.scope.vars.set(name, info);
    return info;
  }

  private pushScope(): void {
    this.scope = new Scope(this.scope);
  }

  private popScope(): void {
    for (const v of this.scope.vars.values()) {
      if (v.kind === 'local' && !v.used && !v.name.startsWith('_')) {
        this.warn(`unused variable '${v.name}'`, v.span, `if this is intentional, rename it to '_${v.name}'`);
      }
    }
    this.scope = this.scope.parent!;
  }

  private signature(lam: A.Lambda): Type {
    if (lam.ty) return lam.ty;
    const params = lam.params.map((p) => {
      const t = this.resolveType(p.type);
      if (t.k === 'void') this.err('a parameter cannot have type void', p.type.span);
      return t;
    });
    const ty = fnType(params, lam.ret ? this.resolveType(lam.ret) : VOID);
    lam.ty = ty;
    return ty;
  }

  private resolveType(te: A.TypeExpr): Type {
    switch (te.kind) {
      case 'NamedType': {
        const prim = PRIMITIVES[te.name];
        if (prim) return prim;
        const info = this.structs.get(te.name);
        if (info) return { k: 'struct', info };
        this.err(`unknown type '${te.name}'`, te.span,
          ...suggest(te.name, [...Object.keys(PRIMITIVES), ...this.structs.keys()]));
        return ERROR;
      }
      case 'ArrayType': {
        const elem = this.resolveType(te.elem);
        if (elem.k === 'void') {
          this.err('an array cannot hold void', te.elem.span);
          return ERROR;
        }
        return arrayOf(elem);
      }
      case 'FnType': {
        const params = te.params.map((p) => {
          const t = this.resolveType(p);
          if (t.k === 'void') this.err('a parameter cannot have type void', p.span);
          return t;
        });
        return fnType(params, te.ret ? this.resolveType(te.ret) : VOID);
      }
    }
  }

  private checkBody(lam: A.Lambda, ty: Type): void {
    if (ty.k !== 'fn') return;
    const savedScope = this.scope;
    const savedFn = this.fn;
    this.fn = { ret: ty.ret, loopDepth: 0 };
    this.scope = new Scope(savedScope);
    lam.params.forEach((p, i) => {
      this.declareVar(p.name, { ty: ty.params[i], mutable: false, span: p.nameSpan, kind: 'param' });
    });
    this.checkBlock(lam.body);
    if (ty.ret.k !== 'void' && ty.ret.k !== 'error' && !alwaysReturns(lam.body)) {
      const what = lam.nameSpan ? `function '${lam.name}'` : 'this function';
      const span = lam.nameSpan ?? { start: lam.span.start, end: lam.span.start + 2 };
      this.err(`${what} may finish without returning a value`, span,
        `its return type is ${show(ty.ret)}, so every path must end in a return`);
    }
    this.scope = savedScope;
    this.fn = savedFn;
  }

  // ------------------------------------------------------------ statements

  private checkBlock(b: A.Block): void {
    this.pushScope();
    let reported = false;
    let done = false;
    for (const s of b.stmts) {
      if (done && !reported) {
        this.warn('unreachable code', s.span);
        reported = true;
      }
      this.checkStmt(s);
      if (s.kind === 'Break' || s.kind === 'Continue' || alwaysReturns(s)) done = true;
    }
    this.popScope();
  }

  private checkStmt(s: A.Stmt): void {
    switch (s.kind) {
      case 'Block':
        this.checkBlock(s);
        break;
      case 'Let':
        this.checkLet(s, false);
        break;
      case 'FnDecl': {
        const ty = this.signature(s.lambda);
        this.declareVar(s.name, { ty, mutable: false, span: s.nameSpan, kind: 'local' });
        this.checkBody(s.lambda, ty);
        break;
      }
      case 'Assign':
        this.checkAssign(s);
        break;
      case 'ExprStmt':
        this.checkExpr(s.expr);
        if (s.expr.kind !== 'Call') this.warn('expression result is unused', s.expr.span);
        break;
      case 'If':
        this.checkAgainst(s.cond, BOOL, 'if condition');
        this.checkBlock(s.then);
        if (s.else) this.checkStmt(s.else);
        break;
      case 'While':
        this.checkAgainst(s.cond, BOOL, 'while condition');
        this.loop(() => this.checkBlock(s.body));
        break;
      case 'ForRange':
        this.checkAgainst(s.start, INT, 'range start');
        this.checkAgainst(s.end, INT, 'range end');
        this.pushScope();
        this.declareVar(s.name, { ty: INT, mutable: false, span: s.nameSpan, kind: 'local' });
        this.loop(() => this.checkBlock(s.body));
        this.popScope();
        break;
      case 'ForEach': {
        const it = this.checkExpr(s.iterable);
        let elem: Type = ERROR;
        if (it.k === 'array') elem = it.elem;
        else if (it.k === 'string') elem = STRING;
        else if (it.k !== 'error') {
          this.err(`cannot iterate over a value of type ${show(it)}`, s.iterable.span,
            'for-in loops work on arrays, strings and ranges (a..b)');
        }
        this.pushScope();
        this.declareVar(s.name, { ty: elem, mutable: false, span: s.nameSpan, kind: 'local' });
        this.loop(() => this.checkBlock(s.body));
        this.popScope();
        break;
      }
      case 'Return': {
        if (!this.fn) {
          this.err('return outside of a function', s.span);
          break;
        }
        const ret = this.fn.ret;
        if (s.value) {
          if (ret.k === 'void') {
            this.checkExpr(s.value);
            this.err('this function returns void, so return cannot have a value', s.value.span,
              'declare a return type, e.g. `fn f() -> int`');
          } else {
            this.checkAgainst(s.value, ret, 'return value');
          }
        } else if (ret.k !== 'void' && ret.k !== 'error') {
          this.err(`missing return value; this function returns ${show(ret)}`, s.span);
        }
        break;
      }
      case 'Break':
      case 'Continue':
        if (!this.fn || this.fn.loopDepth === 0) {
          this.err(`'${s.kind.toLowerCase()}' outside of a loop`, s.span);
        }
        break;
    }
  }

  private loop(body: () => void): void {
    if (this.fn) this.fn.loopDepth++;
    body();
    if (this.fn) this.fn.loopDepth--;
  }

  private checkLet(s: A.LetStmt, global: boolean): void {
    let ty: Type;
    if (s.annot) {
      ty = this.resolveType(s.annot);
      if (ty.k === 'void') this.err('a variable cannot have type void', s.annot.span);
      this.checkAgainst(s.init, ty);
    } else {
      ty = this.checkExpr(s.init);
      if (ty.k === 'void') {
        this.err(`cannot initialize '${s.name}' with a value of type void`, s.init.span);
        ty = ERROR;
      }
    }
    this.declareVar(s.name, { ty, mutable: s.mutable, span: s.nameSpan, kind: global ? 'global' : 'local' });
  }

  private checkAssign(s: A.AssignStmt): void {
    const compound = s.op !== '=';
    const target = this.checkPlace(s.target, compound);
    if (!compound) {
      this.checkAgainst(s.value, target);
      return;
    }
    const value = this.checkExpr(s.value, target);
    const result = this.binaryResult(s.op[0] as A.BinOp, target, value, s.span);
    if (!typeEq(result, target)) this.mismatch(s.value.span, target, result);
  }

  /** Checks an assignment target and returns its type. */
  private checkPlace(target: A.Expr, reads: boolean): Type {
    if (target.kind === 'Ident') {
      const v = this.scope.lookup(target.name);
      if (!v) {
        this.unknownName(target.name, target.span);
        target.ty = ERROR;
        return ERROR;
      }
      if (reads) v.used = true;
      if (v.kind === 'fn') {
        this.err(`cannot assign to function '${v.name}'`, target.span);
      } else if (v.kind === 'param') {
        this.err(`cannot assign to parameter '${v.name}'`, target.span,
          `copy it into a mutable variable first: \`var ${v.name}2 = ${v.name};\``);
      } else if (!v.mutable) {
        this.err(`cannot assign to '${v.name}' because it was declared with 'let'`, target.span,
          `declare it with 'var' to make it mutable`);
      }
      target.ty = v.ty;
      return v.ty;
    }
    if (target.kind === 'Index') {
      const t = this.checkExpr(target);
      if (target.object.ty?.k === 'string') {
        this.err('strings are immutable; build a new string instead', target.span);
      }
      return t;
    }
    // Fields are always assignable; invalid targets were reported by the parser.
    return this.checkExpr(target);
  }

  // ------------------------------------------------------------ expressions

  private checkExpr(e: A.Expr, expected?: Type): Type {
    const t = this.infer(e, expected);
    e.ty = t;
    return t;
  }

  private checkAgainst(e: A.Expr, expected: Type, what?: string): Type {
    const t = this.checkExpr(e, expected);
    if (!typeEq(t, expected)) this.mismatch(e.span, expected, t, what);
    return t;
  }

  private mismatch(span: Span, expected: Type, found: Type, what?: string): void {
    const notes: string[] = [];
    if (expected.k === 'float' && found.k === 'int') {
      notes.push('ints never convert to floats implicitly; use float(x) or write a decimal point (1.0)');
    } else if (expected.k === 'int' && found.k === 'float') {
      notes.push('floats never convert to ints implicitly; use int(x), which truncates toward zero');
    } else if (expected.k === 'string' && found.k !== 'string') {
      notes.push('use str(x) to turn a value into a string');
    }
    const ctx = what ? ` in ${what}` : '';
    this.err(`mismatched types${ctx}: expected ${show(expected)}, found ${show(found)}`, span, ...notes);
  }

  private unknownName(name: string, span: Span): void {
    this.err(`unknown name '${name}'`, span, ...suggest(name, [...this.scope.names(), ...BUILTIN_IDS.keys()]));
  }

  private infer(e: A.Expr, expected?: Type): Type {
    switch (e.kind) {
      case 'Int': return INT;
      case 'Float': return FLOAT;
      case 'String': return STRING;
      case 'Bool': return BOOL;

      case 'Ident': {
        const v = this.scope.lookup(e.name);
        if (v) {
          v.used = true;
          return v.ty;
        }
        if (BUILTIN_IDS.has(e.name)) {
          this.err(`builtin function '${e.name}' can only be called, not used as a value`, e.span,
            'wrap it in a lambda, e.g. `fn(x: float) -> float { return sqrt(x); }`');
        } else {
          this.unknownName(e.name, e.span);
        }
        return ERROR;
      }

      case 'Unary': {
        if (e.op === '!') {
          this.checkAgainst(e.operand, BOOL, "operand of '!'");
          return BOOL;
        }
        const t = this.checkExpr(e.operand, expected);
        if (isNumeric(t) || t.k === 'error') return t;
        this.err(`cannot negate a value of type ${show(t)}`, e.span);
        return ERROR;
      }

      case 'Binary': {
        if (e.op === '&&' || e.op === '||') {
          this.checkAgainst(e.left, BOOL, `operand of '${e.op}'`);
          this.checkAgainst(e.right, BOOL, `operand of '${e.op}'`);
          return BOOL;
        }
        const lt = this.checkExpr(e.left);
        const rt = this.checkExpr(e.right, lt);
        return this.binaryResult(e.op, lt, rt, e.span);
      }

      case 'Call':
        return this.checkCall(e);

      case 'Field': {
        const ot = this.checkExpr(e.object);
        if (ot.k === 'error') return ERROR;
        if (ot.k !== 'struct') {
          const notes = ot.k === 'array' || ot.k === 'string' ? [`use len(x) for the length of a ${ot.k}`] : [];
          this.err(`type ${show(ot)} has no field '${e.name}'`, e.nameSpan, ...notes);
          return ERROR;
        }
        const index = ot.info.fields.findIndex((f) => f.name === e.name);
        if (index < 0) {
          this.err(`struct ${ot.info.name} has no field '${e.name}'`, e.nameSpan,
            ...suggest(e.name, ot.info.fields.map((f) => f.name)));
          return ERROR;
        }
        e.index = index;
        return ot.info.fields[index].ty;
      }

      case 'Index': {
        const ot = this.checkExpr(e.object);
        this.checkAgainst(e.index, INT, 'index');
        if (ot.k === 'array') return ot.elem;
        if (ot.k === 'string') return STRING;
        if (ot.k !== 'error') this.err(`cannot index into a value of type ${show(ot)}`, e.object.span);
        return ERROR;
      }

      case 'Array': {
        const want = expected?.k === 'array' ? expected.elem : undefined;
        if (e.elements.length === 0) {
          if (want) return arrayOf(want);
          this.err('cannot infer the element type of an empty array', e.span,
            'add a type annotation, e.g. `let xs: [int] = [];`');
          return ERROR;
        }
        const elem = want ?? this.checkExpr(e.elements[0]);
        for (let i = want ? 0 : 1; i < e.elements.length; i++) {
          this.checkAgainst(e.elements[i], elem, 'array element');
        }
        if (elem.k === 'void') {
          this.err('an array cannot hold void', e.span);
          return ERROR;
        }
        return arrayOf(elem);
      }

      case 'StructLit': {
        const info = this.structs.get(e.name);
        if (!info) {
          this.err(`unknown struct '${e.name}'`, e.nameSpan, ...suggest(e.name, this.structs.keys()));
          for (const f of e.fields) this.checkExpr(f.value);
          return ERROR;
        }
        e.info = info;
        const seen = new Set<string>();
        for (const f of e.fields) {
          const index = info.fields.findIndex((x) => x.name === f.name);
          if (index < 0) {
            this.err(`struct ${info.name} has no field '${f.name}'`, f.nameSpan,
              ...suggest(f.name, info.fields.map((x) => x.name)));
            this.checkExpr(f.value);
            continue;
          }
          if (seen.has(f.name)) this.err(`field '${f.name}' is given more than once`, f.nameSpan);
          seen.add(f.name);
          f.index = index;
          this.checkAgainst(f.value, info.fields[index].ty, `field '${f.name}'`);
        }
        const missing = info.fields.filter((f) => !seen.has(f.name)).map((f) => `'${f.name}'`);
        if (missing.length > 0) {
          this.err(`missing ${missing.length === 1 ? 'field' : 'fields'} ${missing.join(', ')} in ${info.name} literal`, e.nameSpan);
        }
        return { k: 'struct', info };
      }

      case 'Lambda': {
        const ty = this.signature(e);
        this.checkBody(e, ty);
        return ty;
      }
    }
  }

  private binaryResult(op: A.BinOp, lt: Type, rt: Type, span: Span): Type {
    const comparison = COMPARISONS.has(op);
    if (lt.k === 'error' || rt.k === 'error') return comparison ? BOOL : ERROR;

    if (op === '==' || op === '!=') {
      if (!typeEq(lt, rt)) this.err(`cannot compare ${show(lt)} with ${show(rt)}`, span, ...this.conversionNotes(op, lt, rt));
      else if (lt.k === 'void') this.err('cannot compare void values', span);
      return BOOL;
    }
    if (comparison) {
      if (typeEq(lt, rt) && (isNumeric(lt) || lt.k === 'string')) return BOOL;
      this.err(`operator '${op}' cannot be applied to ${show(lt)} and ${show(rt)}`, span, ...this.conversionNotes(op, lt, rt));
      return BOOL;
    }
    if (lt.k === 'int' && rt.k === 'int') return INT;
    if (lt.k === 'float' && rt.k === 'float') return FLOAT;
    if (op === '+' && lt.k === 'string' && rt.k === 'string') return STRING;
    this.err(`operator '${op}' cannot be applied to ${show(lt)} and ${show(rt)}`, span, ...this.conversionNotes(op, lt, rt));
    return ERROR;
  }

  private conversionNotes(op: string, lt: Type, rt: Type): string[] {
    if (isNumeric(lt) && isNumeric(rt)) return ['ints and floats never mix implicitly; convert one side with float(x) or int(x)'];
    if (op === '+' && (lt.k === 'string' || rt.k === 'string')) return ['use str(x) to turn a value into a string'];
    return [];
  }

  private checkCall(e: A.Call): Type {
    const callee = e.callee;
    if (callee.kind === 'Ident' && BUILTIN_IDS.has(callee.name) && !this.scope.lookup(callee.name)) {
      e.builtin = callee.name;
      return this.checkBuiltin(e, callee.name);
    }
    const ct = this.checkExpr(callee);
    if (ct.k !== 'fn') {
      if (ct.k !== 'error') this.err(`cannot call a value of type ${show(ct)}`, callee.span);
      for (const a of e.args) this.checkExpr(a);
      return ERROR;
    }
    const name = callee.kind === 'Ident' ? `'${callee.name}'` : 'this function';
    if (e.args.length !== ct.params.length) {
      this.err(`${name} expects ${plural(ct.params.length, 'argument')}, found ${e.args.length}`, e.span);
    }
    e.args.forEach((a, i) => {
      if (i < ct.params.length) this.checkAgainst(a, ct.params[i], `argument ${i + 1} of ${name}`);
      else this.checkExpr(a);
    });
    return ct.ret;
  }

  private checkBuiltin(e: A.Call, name: string): Type {
    const args = e.args;
    const arity = (min: number, max = min): boolean => {
      if (args.length >= min && args.length <= max) return true;
      const want = min === max ? plural(min, 'argument') : `${min} to ${max} arguments`;
      this.err(`'${name}' expects ${want}, found ${args.length}`, e.span);
      for (const a of args) this.checkExpr(a);
      return false;
    };
    const expect = (i: number, t: Type) => this.checkAgainst(args[i], t, `argument ${i + 1} of '${name}'`);

    switch (name) {
      case 'print':
        for (const a of args) {
          if (this.checkExpr(a).k === 'void') this.err('cannot print a void value', a.span);
        }
        return VOID;
      case 'len': {
        if (!arity(1)) return INT;
        const t = this.checkExpr(args[0]);
        if (t.k !== 'array' && t.k !== 'string' && t.k !== 'error') {
          this.err(`len expects an array or string, found ${show(t)}`, args[0].span);
        }
        return INT;
      }
      case 'push': {
        if (!arity(2)) return VOID;
        const t = this.checkExpr(args[0]);
        if (t.k === 'array') {
          this.checkAgainst(args[1], t.elem, "value passed to 'push'");
        } else {
          this.checkExpr(args[1]);
          if (t.k !== 'error') this.err(`push expects an array, found ${show(t)}`, args[0].span);
        }
        return VOID;
      }
      case 'pop': {
        if (!arity(1)) return ERROR;
        const t = this.checkExpr(args[0]);
        if (t.k === 'array') return t.elem;
        if (t.k !== 'error') this.err(`pop expects an array, found ${show(t)}`, args[0].span);
        return ERROR;
      }
      case 'str': {
        if (!arity(1)) return STRING;
        if (this.checkExpr(args[0]).k === 'void') this.err('cannot convert a void value to a string', args[0].span);
        return STRING;
      }
      case 'int':
      case 'float': {
        const result = name === 'int' ? INT : FLOAT;
        if (!arity(1)) return result;
        const t = this.checkExpr(args[0]);
        if (!isNumeric(t) && t.k !== 'string' && t.k !== 'error') {
          this.err(`${name} expects an int, float or string, found ${show(t)}`, args[0].span);
        }
        return result;
      }
      case 'sqrt':
        if (arity(1)) expect(0, FLOAT);
        return FLOAT;
      case 'floor':
      case 'ceil':
      case 'round':
        if (arity(1)) expect(0, FLOAT);
        return INT;
      case 'pow':
        if (arity(2)) {
          expect(0, FLOAT);
          expect(1, FLOAT);
        }
        return FLOAT;
      case 'abs': {
        if (!arity(1)) return ERROR;
        const t = this.checkExpr(args[0]);
        if (isNumeric(t) || t.k === 'error') return t;
        this.err(`abs expects an int or float, found ${show(t)}`, args[0].span);
        return ERROR;
      }
      case 'min':
      case 'max': {
        if (!arity(2)) return ERROR;
        const t = this.checkExpr(args[0]);
        if (!isNumeric(t) && t.k !== 'error') {
          this.err(`${name} expects ints or floats, found ${show(t)}`, args[0].span);
          this.checkExpr(args[1]);
          return ERROR;
        }
        expect(1, t);
        return t;
      }
      case 'clock':
      case 'random':
        arity(0);
        return FLOAT;
      case 'assert':
        if (arity(1, 2)) {
          expect(0, BOOL);
          if (args.length === 2) expect(1, STRING);
        }
        return VOID;
      case 'substr':
        if (arity(3)) {
          expect(0, STRING);
          expect(1, INT);
          expect(2, INT);
        }
        return STRING;
      case 'chr':
        if (arity(1)) expect(0, INT);
        return STRING;
      case 'ord':
        if (arity(1)) expect(0, STRING);
        return INT;
      case 'join':
        if (arity(2)) {
          expect(0, arrayOf(STRING));
          expect(1, STRING);
        }
        return STRING;
      case 'split':
        if (arity(2)) {
          expect(0, STRING);
          expect(1, STRING);
        }
        return arrayOf(STRING);
    }
    throw new Error(`internal error: builtin '${name}' has no signature`);
  }
}
