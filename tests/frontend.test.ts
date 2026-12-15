import assert from 'node:assert/strict';
import { test } from 'node:test';
import type * as A from '../src/ast.ts';
import type { Diagnostic } from '../src/diagnostics.ts';
import { renderDiagnostic } from '../src/diagnostics.ts';
import { lex } from '../src/lexer.ts';
import { parse } from '../src/parser.ts';
import { compile } from '../src/sable.ts';
import { SourceFile } from '../src/span.ts';

function tokens(src: string) {
  const diags: Diagnostic[] = [];
  const toks = lex(new SourceFile('t.sb', src), diags);
  return { kinds: toks.map((t) => t.kind), toks, diags };
}

/** Renders an expression as an S-expression to make precedence visible. */
function sexpr(e: A.Expr): string {
  switch (e.kind) {
    case 'Int': case 'Float': return String(e.value);
    case 'String': return JSON.stringify(e.value);
    case 'Bool': return String(e.value);
    case 'Ident': return e.name;
    case 'Unary': return `(${e.op} ${sexpr(e.operand)})`;
    case 'Binary': return `(${e.op} ${sexpr(e.left)} ${sexpr(e.right)})`;
    case 'Call': return `(call ${sexpr(e.callee)}${e.args.map((a) => ` ${sexpr(a)}`).join('')})`;
    case 'Field': return `(. ${sexpr(e.object)} ${e.name})`;
    case 'Index': return `([] ${sexpr(e.object)} ${sexpr(e.index)})`;
    case 'Array': return `[${e.elements.map(sexpr).join(' ')}]`;
    case 'StructLit': return `(${e.name} ${e.fields.map((f) => `${f.name}=${sexpr(f.value)}`).join(' ')})`;
    case 'Lambda': return `(fn ${e.params.map((p) => p.name).join(' ')})`;
  }
}

function parseExpr(src: string): string {
  const diags: Diagnostic[] = [];
  const mod = parse(lex(new SourceFile('t.sb', `fn f() { ${src}; }`), diags), diags);
  assert.deepEqual(diags.map((d) => d.message), []);
  const stmt = (mod.items[0] as A.FnDecl).lambda.body.stmts[0] as A.ExprStmt;
  return sexpr(stmt.expr);
}

test('lexer: ranges are not floats', () => {
  assert.deepEqual(tokens('0..10').kinds, ['int', '..', 'int', 'eof']);
  assert.deepEqual(tokens('1..=3').kinds, ['int', '..=', 'int', 'eof']);
  assert.deepEqual(tokens('1.5 2e3 7').kinds, ['float', 'float', 'int', 'eof']);
  assert.deepEqual(tokens('x.y').kinds, ['ident', '.', 'ident', 'eof']);
});

test('lexer: string escapes', () => {
  const { toks, diags } = tokens(String.raw`"a\n\"b\u{41}\\"`);
  assert.equal(diags.length, 0);
  assert.equal(toks[0].value, 'a\n"bA\\');
});

test('lexer: comments nest and are skipped', () => {
  assert.deepEqual(tokens('a /* x /* y */ z */ b // c\nd').kinds, ['ident', 'ident', 'ident', 'eof']);
  assert.match(tokens('/* open').diags[0].message, /unterminated block comment/);
});

test('lexer: keywords versus identifiers', () => {
  assert.deepEqual(tokens('fn fnord let letter').kinds, ['fn', 'ident', 'let', 'ident', 'eof']);
});

test('lexer: numeric literal errors', () => {
  assert.match(tokens('2147483648').diags[0].message, /too large/);
  assert.equal(tokens('2147483647').diags.length, 0);
  assert.match(tokens('12abc').diags[0].message, /invalid number literal/);
});

test('parser: precedence and associativity', () => {
  assert.equal(parseExpr('1 + 2 * 3'), '(+ 1 (* 2 3))');
  assert.equal(parseExpr('1 - 2 - 3'), '(- (- 1 2) 3)');
  assert.equal(parseExpr('a || b && c'), '(|| a (&& b c))');
  assert.equal(parseExpr('a < b == c < d'), '(== (< a b) (< c d))');
  assert.equal(parseExpr('-a * !b'), '(* (- a) (! b))');
  assert.equal(parseExpr('f(x)[0].y(1, 2)'), '(call (. ([] (call f x) 0) y) 1 2)');
  assert.equal(parseExpr('(1 + 2) * 3'), '(* (+ 1 2) 3)');
});

test('parser: struct literals and shorthand', () => {
  assert.equal(parseExpr('P { x: 1, y }'), '(P x=1 y=y)');
  assert.equal(parseExpr('[P { x: 1 }, P {}]'), '[(P x=1) (P )]');
});

test('parser: a struct name in a condition starts the body, not a literal', () => {
  const r = compile('struct P { x: int }\nfn main() { let p = P { x: 1 }; if p == (P { x: 1 }) { print(1); } }');
  assert.deepEqual(r.diagnostics.map((d) => d.message), []);
  const bad = compile('fn main() { let ok = true; if ok { print(1); } while ok { break; } }');
  assert.deepEqual(bad.diagnostics.map((d) => d.message), []);
});

test('parser: recovers and reports several errors', () => {
  const r = compile('fn main() {\n  let a = ;\n  let b = 1 +;\n  let c = 3;\n  print(c)\n}\n');
  assert.equal(r.diagnostics.length, 3);
  assert.deepEqual(r.diagnostics.map((d) => r.file.location(d.span.start).line), [2, 3, 5]);
});

test('checker: bidirectional typing of empty literals', () => {
  const r = compile(`
    fn main() {
      var grid: [[int]] = [];
      push(grid, []);
      let f: fn([float]) -> int = fn(xs: [float]) -> int { return len(xs); };
      print(f([]), grid);
    }`);
  assert.deepEqual(r.diagnostics, []);
});

test('checker: locals may shadow builtins and outer names', () => {
  const r = compile(`
    fn main() {
      let len = fn(x: int) -> int { return x * 2; };
      print(len(4));
      let v = 1;
      { let v = "inner"; print(v); }
      print(v);
    }`);
  assert.deepEqual(r.diagnostics, []);
});

test('checker: recursive struct types', () => {
  const r = compile(`
    struct Node { value: int, next: [Node] }
    fn main() {
      let tail = Node { value: 2, next: [] };
      let head = Node { value: 1, next: [tail] };
      print(head.next[0].value);
    }`);
  assert.deepEqual(r.diagnostics, []);
});

test('diagnostics render with a caret under the span', () => {
  const r = compile('fn main() {\n    let ratio: float = 10;\n    print(ratio);\n}\n', 'demo.sb');
  const text = renderDiagnostic(r.diagnostics[0], r.file);
  assert.equal(text, [
    'error: mismatched types: expected float, found int',
    ' --> demo.sb:2:24',
    '  |',
    '2 |     let ratio: float = 10;',
    '  |                        ^^',
    '  = note: ints never convert to floats implicitly; use float(x) or write a decimal point (1.0)',
  ].join('\n'));
});
