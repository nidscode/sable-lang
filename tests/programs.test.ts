/**
 * Golden tests: every .sb file under tests/programs states its expected
 * behavior in comments.
 *
 *   print(1 + 2);   // expect: 3                 one line of stdout, in order
 *   let x: int = 1.5; // error: expected int     compile error on this line
 *   foo();          // warning: unused           warning on this line (warnings are
 *                                                only checked if a file declares some)
 *   xs[9];          // runtime error: out of bounds   the run fails with this message;
 *                                                on a code line, the error must be raised there
 *
 * Programs that compile are run twice, normally and with the GC in stress mode
 * (a full collection before every allocation), and must behave the same.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatShort } from '../src/diagnostics.ts';
import { type RunResult, run } from '../src/sable.ts';

const root = fileURLToPath(new URL('./programs', import.meta.url));

interface Expectations {
  output: string[];
  errors: { line: number; text: string }[];
  warnings: { line: number; text: string }[];
  runtime: { line: number | null; text: string } | null;
}

function parseExpectations(source: string): Expectations {
  const ex: Expectations = { output: [], errors: [], warnings: [], runtime: null };
  source.split(/\r?\n/).forEach((lineText, i) => {
    const line = i + 1;
    const m = /\/\/ (expect|error|warning|runtime error):(?: (.*))?$/.exec(lineText);
    if (!m) return;
    const text = m[2] ?? '';
    const onCodeLine = lineText.slice(0, m.index).trim() !== '';
    switch (m[1]) {
      case 'expect': ex.output.push(text); break;
      case 'error': ex.errors.push({ line, text }); break;
      case 'warning': ex.warnings.push({ line, text }); break;
      case 'runtime error': ex.runtime = { line: onCodeLine ? line : null, text }; break;
    }
  });
  return ex;
}

function checkDiagnostics(kind: 'error' | 'warning', result: RunResult, expected: { line: number; text: string }[]): void {
  const actual = result.diagnostics
    .filter((d) => d.severity === kind)
    .map((d) => ({
      line: result.file.location(d.span.start).line,
      message: [d.message, ...d.notes].join(' | '),
      short: formatShort(d, result.file),
    }));
  const unmatched = [...actual];
  for (const want of expected) {
    const i = unmatched.findIndex((a) => a.line === want.line && a.message.includes(want.text));
    assert.ok(i >= 0, `expected ${kind} on line ${want.line} containing "${want.text}"\nactual ${kind}s:\n${actual.map((a) => a.short).join('\n') || '(none)'}`);
    unmatched.splice(i, 1);
  }
  assert.deepEqual(unmatched.map((a) => a.short), [], `unexpected ${kind}s`);
}

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.sb'))
    .map((f) => join(dir, f))
    .sort();
}

for (const path of files(root)) {
  const name = relative(root, path).replace(/\\/g, '/');
  test(name, () => {
    const source = readFileSync(path, 'utf8');
    const ex = parseExpectations(source);
    const result = run(source, name, { maxSteps: 50_000_000 });

    checkDiagnostics('error', result, ex.errors);
    if (ex.warnings.length > 0) checkDiagnostics('warning', result, ex.warnings);
    if (ex.errors.length > 0) return;

    assert.ok(result.program, 'program should compile');
    if (ex.runtime) {
      assert.ok(result.runtimeError, `expected runtime error "${ex.runtime.text}"`);
      assert.ok(result.runtimeError.message.includes(ex.runtime.text),
        `runtime error "${result.runtimeError.message}" should contain "${ex.runtime.text}"`);
      if (ex.runtime.line !== null) assert.equal(result.runtimeError.frames[0].line, ex.runtime.line, 'runtime error line');
    } else {
      assert.equal(result.runtimeError, null, `unexpected runtime error: ${result.runtimeError?.message}`);
    }
    assert.deepEqual(result.output, ex.output);

    const stressed = run(source, name, { gcStress: true, maxSteps: 50_000_000 });
    assert.deepEqual(stressed.output, result.output, 'output must not change under GC stress');
    assert.equal(stressed.runtimeError?.message, result.runtimeError?.message);
  });
}
