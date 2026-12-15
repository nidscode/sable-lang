import type * as A from './ast.ts';
import { type Diagnostic, error } from './diagnostics.ts';
import type { Token } from './lexer.ts';
import { type Span, cover } from './span.ts';

/** Thrown to unwind to the nearest recovery point; the diagnostic is already recorded. */
class ParseError extends Error {}

const PRECEDENCE: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '==': 3, '!=': 3,
  '<': 4, '<=': 4, '>': 4, '>=': 4,
  '+': 5, '-': 5,
  '*': 6, '/': 6, '%': 6,
};

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=']);
const STMT_START = new Set(['let', 'var', 'if', 'while', 'for', 'return', 'break', 'continue', 'fn']);
const ITEM_START = new Set(['fn', 'struct', 'let', 'var']);

export function parse(tokens: Token[], diags: Diagnostic[]): A.Module {
  return new Parser(tokens, diags).module();
}

function describe(t: Token): string {
  switch (t.kind) {
    case 'eof': return 'end of file';
    case 'ident': return `'${t.text}'`;
    case 'int':
    case 'float': return `number ${t.text}`;
    case 'string': return 'a string literal';
    default: return `'${t.text}'`;
  }
}

function label(kind: string): string {
  return kind === 'ident' ? 'a name' : `'${kind}'`;
}

class Parser {
  private pos = 0;
  /** True while parsing an `if`/`while`/`for` header, where `Name {` starts the body, not a struct literal. */
  private noStruct = false;
  private readonly tokens: Token[];
  private readonly diags: Diagnostic[];

  constructor(tokens: Token[], diags: Diagnostic[]) {
    this.tokens = tokens;
    this.diags = diags;
  }

  // ------------------------------------------------------------ token helpers

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private at(kind: string): boolean {
    return this.peek().kind === kind;
  }

  private advance(): Token {
    const t = this.peek();
    if (t.kind !== 'eof') this.pos++;
    return t;
  }

  private eat(kind: string): Token | null {
    return this.at(kind) ? this.advance() : null;
  }

  private expect(kind: string, context = ''): Token {
    if (this.at(kind)) return this.advance();
    const t = this.peek();
    // A missing closer or terminator is reported right after the previous token,
    // which is where the user needs to type it.
    const closer = kind === ';' || kind === ')' || kind === ']' || kind === '}';
    const span: Span = closer && this.pos > 0
      ? { start: this.tokens[this.pos - 1].span.end, end: this.tokens[this.pos - 1].span.end }
      : t.span;
    throw this.fail(`expected ${label(kind)}${context ? ` ${context}` : ''}, found ${describe(t)}`, span);
  }

  private fail(message: string, span: Span, ...notes: string[]): ParseError {
    this.diags.push(error(message, span, ...notes));
    return new ParseError(message);
  }

  private withStructs<T>(f: () => T): T {
    const saved = this.noStruct;
    this.noStruct = false;
    try {
      return f();
    } finally {
      this.noStruct = saved;
    }
  }

  private header(): A.Expr {
    const saved = this.noStruct;
    this.noStruct = true;
    try {
      return this.expression();
    } finally {
      this.noStruct = saved;
    }
  }

  private list<T>(close: string, item: () => T): T[] {
    const out: T[] = [];
    while (!this.at(close) && !this.at('eof')) {
      out.push(item());
      if (!this.eat(',')) break;
    }
    return out;
  }

  // ------------------------------------------------------------ items

  module(): A.Module {
    const items: A.Item[] = [];
    while (!this.at('eof')) {
      const before = this.pos;
      try {
        items.push(this.item());
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        this.syncItem();
        if (this.pos === before) this.advance();
      }
    }
    return { items };
  }

  private syncItem(): void {
    let depth = 0;
    while (!this.at('eof')) {
      const k = this.peek().kind;
      if (depth === 0 && ITEM_START.has(k)) return;
      if (k === '{') depth++;
      else if (k === '}') depth = Math.max(0, depth - 1);
      this.advance();
    }
  }

  private item(): A.Item {
    switch (this.peek().kind) {
      case 'fn': return this.fnDecl();
      case 'struct': return this.structDecl();
      case 'let':
      case 'var': return this.letStmt();
    }
    const t = this.peek();
    throw this.fail(`expected 'fn', 'struct', 'let' or 'var' at top level, found ${describe(t)}`, t.span,
      'statements must be written inside a function such as `fn main() { ... }`');
  }

  private fnDecl(): A.FnDecl {
    const start = this.expect('fn').span.start;
    const name = this.expect('ident', "after 'fn'");
    const lambda = this.fnRest(start, name.text, name.span);
    return { kind: 'FnDecl', name: name.text, nameSpan: name.span, lambda, span: lambda.span };
  }

  /** Parses `(params) [-> type] { body }` after `fn` (and the name, if any). */
  private fnRest(start: number, name: string, nameSpan: Span | null): A.Lambda {
    this.expect('(', name === '<lambda>' ? "after 'fn'" : `after function name '${name}'`);
    const params = this.list(')', () => {
      const p = this.expect('ident', 'for a parameter');
      this.expect(':', `after parameter '${p.text}' (parameters need a type)`);
      return { name: p.text, nameSpan: p.span, type: this.typeExpr() };
    });
    this.expect(')', 'to close the parameter list');
    const ret = this.eat('->') ? this.typeExpr() : null;
    const body = this.block();
    return { kind: 'Lambda', name, nameSpan, params, ret, body, span: { start, end: body.span.end } };
  }

  private structDecl(): A.StructDecl {
    const start = this.expect('struct').span.start;
    const name = this.expect('ident', "after 'struct'");
    this.expect('{', `to start the body of struct '${name.text}'`);
    const fields = this.list('}', () => {
      const f = this.expect('ident', 'for a field');
      this.expect(':', `after field '${f.text}'`);
      return { name: f.text, nameSpan: f.span, type: this.typeExpr() };
    });
    const end = this.expect('}', 'to close the struct body').span.end;
    return { kind: 'StructDecl', name: name.text, nameSpan: name.span, fields, span: { start, end } };
  }

  // ------------------------------------------------------------ statements

  private block(): A.Block {
    const open = this.expect('{', 'to start a block');
    const stmts: A.Stmt[] = [];
    while (!this.at('}') && !this.at('eof')) {
      const before = this.pos;
      try {
        stmts.push(this.statement());
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        this.syncStmt();
        if (this.pos === before && !this.at('}')) this.advance();
      }
    }
    const close = this.expect('}', 'to close the block');
    return { kind: 'Block', stmts, span: { start: open.span.start, end: close.span.end } };
  }

  /** Skips to just after the next `;`, or to the next `}` or statement keyword at this nesting level. */
  private syncStmt(): void {
    const start = this.pos;
    let depth = 0;
    while (!this.at('eof')) {
      const k = this.peek().kind;
      if (depth === 0) {
        if (k === ';') {
          this.advance();
          return;
        }
        if (k === '}') return;
        if (STMT_START.has(k) && this.pos > start) return;
      }
      if (k === '{') depth++;
      else if (k === '}') depth--;
      this.advance();
    }
  }

  private statement(): A.Stmt {
    const t = this.peek();
    switch (t.kind) {
      case 'let':
      case 'var':
        return this.letStmt();
      case 'if':
        return this.ifStmt();
      case 'while': {
        this.advance();
        const cond = this.header();
        const body = this.block();
        return { kind: 'While', cond, body, span: { start: t.span.start, end: body.span.end } };
      }
      case 'for':
        return this.forStmt();
      case 'return': {
        this.advance();
        const value = this.at(';') || this.at('}') ? null : this.expression();
        const end = this.expect(';', 'after return').span.end;
        return { kind: 'Return', value, span: { start: t.span.start, end } };
      }
      case 'break': {
        this.advance();
        const end = this.expect(';', "after 'break'").span.end;
        return { kind: 'Break', span: { start: t.span.start, end } };
      }
      case 'continue': {
        this.advance();
        const end = this.expect(';', "after 'continue'").span.end;
        return { kind: 'Continue', span: { start: t.span.start, end } };
      }
      case '{':
        return this.block();
      case 'fn':
        if (this.peek(1).kind === 'ident') return this.fnDecl();
        break;
      case 'struct':
        throw this.fail('struct declarations are only allowed at top level', t.span);
    }

    const expr = this.expression();
    const op = this.peek();
    if (ASSIGN_OPS.has(op.kind)) {
      this.advance();
      if (expr.kind !== 'Ident' && expr.kind !== 'Field' && expr.kind !== 'Index') {
        this.diags.push(error('invalid assignment target', expr.span,
          'only variables, fields (a.b) and array elements (a[i]) can be assigned'));
      }
      const value = this.expression();
      const end = this.expect(';', 'after assignment').span.end;
      return { kind: 'Assign', target: expr, op: op.kind as A.AssignOp, value, span: { start: expr.span.start, end } };
    }
    const end = this.expect(';', 'after expression').span.end;
    return { kind: 'ExprStmt', expr, span: { start: expr.span.start, end } };
  }

  private letStmt(): A.LetStmt {
    const kw = this.advance();
    const name = this.expect('ident', `after '${kw.kind}'`);
    const annot = this.eat(':') ? this.typeExpr() : null;
    this.expect('=', `after '${kw.kind} ${name.text}' (variables must be initialized)`);
    const init = this.expression();
    const end = this.expect(';', 'after declaration').span.end;
    return {
      kind: 'Let', mutable: kw.kind === 'var', name: name.text, nameSpan: name.span,
      annot, init, span: { start: kw.span.start, end },
    };
  }

  private ifStmt(): A.IfStmt {
    const start = this.expect('if').span.start;
    const cond = this.header();
    const then = this.block();
    let otherwise: A.Block | A.IfStmt | null = null;
    if (this.eat('else')) otherwise = this.at('if') ? this.ifStmt() : this.block();
    return { kind: 'If', cond, then, else: otherwise, span: { start, end: (otherwise ?? then).span.end } };
  }

  private forStmt(): A.ForRangeStmt | A.ForEachStmt {
    const start = this.expect('for').span.start;
    const name = this.expect('ident', "after 'for'");
    this.expect('in', 'after the loop variable');
    const first = this.header();
    if (this.at('..') || this.at('..=')) {
      const inclusive = this.advance().kind === '..=';
      const last = this.header();
      const body = this.block();
      return {
        kind: 'ForRange', name: name.text, nameSpan: name.span, start: first, end: last,
        inclusive, body, span: { start, end: body.span.end },
      };
    }
    const body = this.block();
    return {
      kind: 'ForEach', name: name.text, nameSpan: name.span, iterable: first, body,
      span: { start, end: body.span.end },
    };
  }

  // ------------------------------------------------------------ expressions

  expression(): A.Expr {
    return this.binary(1);
  }

  /** Precedence climbing; all binary operators are left-associative. */
  private binary(minPrec: number): A.Expr {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      const prec = PRECEDENCE[t.kind];
      if (prec === undefined || prec < minPrec) return left;
      this.advance();
      const right = this.binary(prec + 1);
      left = { kind: 'Binary', op: t.kind as A.BinOp, left, right, opSpan: t.span, span: cover(left.span, right.span) };
    }
  }

  private unary(): A.Expr {
    if (this.at('-') || this.at('!')) {
      const t = this.advance();
      const operand = this.unary();
      return { kind: 'Unary', op: t.kind as '-' | '!', operand, span: { start: t.span.start, end: operand.span.end } };
    }
    return this.postfix(this.primary());
  }

  private postfix(expr: A.Expr): A.Expr {
    let e = expr;
    for (;;) {
      if (this.eat('(')) {
        const args = this.withStructs(() => this.list(')', () => this.expression()));
        const end = this.expect(')', 'to close the argument list').span.end;
        e = { kind: 'Call', callee: e, args, span: { start: e.span.start, end } };
      } else if (this.eat('.')) {
        const name = this.expect('ident', "after '.'");
        e = { kind: 'Field', object: e, name: name.text, nameSpan: name.span, span: { start: e.span.start, end: name.span.end } };
      } else if (this.eat('[')) {
        const index = this.withStructs(() => this.expression());
        const end = this.expect(']', 'to close the index').span.end;
        e = { kind: 'Index', object: e, index, span: { start: e.span.start, end } };
      } else {
        return e;
      }
    }
  }

  private primary(): A.Expr {
    const t = this.peek();
    switch (t.kind) {
      case 'int':
        this.advance();
        return { kind: 'Int', value: t.value as number, span: t.span };
      case 'float':
        this.advance();
        return { kind: 'Float', value: t.value as number, span: t.span };
      case 'string':
        this.advance();
        return { kind: 'String', value: t.value as string, span: t.span };
      case 'true':
      case 'false':
        this.advance();
        return { kind: 'Bool', value: t.kind === 'true', span: t.span };
      case 'ident':
        this.advance();
        if (this.at('{') && !this.noStruct) return this.structLit(t);
        return { kind: 'Ident', name: t.text, span: t.span };
      case '(': {
        this.advance();
        const inner = this.withStructs(() => this.expression());
        this.expect(')', 'to close the parenthesized expression');
        return inner;
      }
      case '[': {
        this.advance();
        const elements = this.withStructs(() => this.list(']', () => this.expression()));
        const end = this.expect(']', 'to close the array literal').span.end;
        return { kind: 'Array', elements, span: { start: t.span.start, end } };
      }
      case 'fn':
        this.advance();
        return this.withStructs(() => this.fnRest(t.span.start, '<lambda>', null));
    }
    throw this.fail(`expected an expression, found ${describe(t)}`, t.span);
  }

  private structLit(name: Token): A.StructLit {
    this.expect('{');
    const fields = this.withStructs(() => this.list('}', (): A.FieldInit => {
      const f = this.expect('ident', 'for a field');
      if (this.eat(':')) return { name: f.text, nameSpan: f.span, value: this.expression() };
      // Shorthand: `Point { x, y }` means `Point { x: x, y: y }`.
      return { name: f.text, nameSpan: f.span, value: { kind: 'Ident', name: f.text, span: f.span } };
    }));
    const end = this.expect('}', 'to close the struct literal').span.end;
    return { kind: 'StructLit', name: name.text, nameSpan: name.span, fields, span: { start: name.span.start, end } };
  }

  // ------------------------------------------------------------ types

  private typeExpr(): A.TypeExpr {
    const t = this.peek();
    if (t.kind === 'ident') {
      this.advance();
      return { kind: 'NamedType', name: t.text, span: t.span };
    }
    if (t.kind === '[') {
      this.advance();
      const elem = this.typeExpr();
      const end = this.expect(']', 'to close the array type').span.end;
      return { kind: 'ArrayType', elem, span: { start: t.span.start, end } };
    }
    if (t.kind === 'fn') {
      this.advance();
      this.expect('(', "after 'fn' in a function type");
      const params = this.list(')', () => this.typeExpr());
      let end = this.expect(')', 'to close the parameter types').span.end;
      let ret: A.TypeExpr | null = null;
      if (this.eat('->')) {
        ret = this.typeExpr();
        end = ret.span.end;
      }
      return { kind: 'FnType', params, ret, span: { start: t.span.start, end } };
    }
    throw this.fail(`expected a type, found ${describe(t)}`, t.span);
  }
}
