/**
 * Public API: source text in, diagnostics / bytecode / program output out.
 *
 *   lex -> parse -> check -> compile -> run
 */
import type * as A from './ast.ts';
import type { Program } from './bytecode.ts';
import { Checker } from './checker.ts';
import { compileModule } from './compiler.ts';
import { type Diagnostic, hasErrors } from './diagnostics.ts';
import type { GcStats } from './gc.ts';
import { type Token, lex } from './lexer.ts';
import { parse } from './parser.ts';
import { SourceFile } from './span.ts';
import { RuntimeError, VM, type VMOptions } from './vm.ts';

export interface CompileResult {
  file: SourceFile;
  diagnostics: Diagnostic[];
  tokens: Token[];
  ast: A.Module | null;
  /** Null when there were errors. */
  program: Program | null;
}

export function compile(source: string, name = '<input>'): CompileResult {
  const file = new SourceFile(name, source);
  const diagnostics: Diagnostic[] = [];
  const tokens = lex(file, diagnostics);
  // A malformed token usually derails the parser on the same line; report only the cause.
  const badLines = new Set(diagnostics.filter((d) => d.severity === 'error').map((d) => file.location(d.span.start).line));
  const parseDiagnostics: Diagnostic[] = [];
  const ast = parse(tokens, parseDiagnostics);
  for (const d of parseDiagnostics) {
    if (!badLines.has(file.location(d.span.start).line)) diagnostics.push(d);
  }
  if (hasErrors(diagnostics)) return { file, diagnostics, tokens, ast, program: null };

  const checker = new Checker(diagnostics);
  checker.checkModule(ast);
  if (hasErrors(diagnostics)) return { file, diagnostics, tokens, ast, program: null };

  const program = compileModule(ast, checker.structList, file);
  return { file, diagnostics, tokens, ast, program };
}

export interface RunResult extends CompileResult {
  /** Printed lines, collected only when no `write` callback was given. */
  output: string[];
  runtimeError: RuntimeError | null;
  gc: GcStats | null;
  steps: number;
}

export function run(source: string, name = '<input>', opts: VMOptions = {}): RunResult {
  const compiled = compile(source, name);
  const output: string[] = [];
  if (!compiled.program) return { ...compiled, output, runtimeError: null, gc: null, steps: 0 };

  const vm = new VM(compiled.program, { ...opts, write: opts.write ?? ((line) => output.push(line)) });
  let runtimeError: RuntimeError | null = null;
  try {
    vm.run();
  } catch (e) {
    if (!(e instanceof RuntimeError)) throw e;
    runtimeError = e;
  }
  return { ...compiled, output, runtimeError, gc: vm.heap.snapshot(), steps: vm.steps };
}

export { hasErrors } from './diagnostics.ts';
export { RuntimeError, VM } from './vm.ts';
