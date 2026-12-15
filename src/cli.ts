import { readFileSync } from 'node:fs';
import { disassemble } from './bytecode.ts';
import { type Diagnostic, renderDiagnostic } from './diagnostics.ts';
import { type CompileResult, compile, hasErrors, run } from './sable.ts';
import { formatRuntimeError } from './vm.ts';

const VERSION = '0.1.0';

const USAGE = `Sable ${VERSION}: a statically typed language with a bytecode VM

usage: sable <command> <file.sb> [options]

commands:
  run       compile and run a program
  check     type-check a program without running it
  disasm    print the compiled bytecode
  tokens    print the token stream
  ast       print the syntax tree as JSON

run options:
  --gc-stress        collect garbage before every allocation
  --gc-stats         print heap statistics after the run
  --gc-threshold N   bytes allocated before the first collection
  --max-steps N      stop after N instructions
  --trace            print every instruction as it executes`;

// Exit codes follow BSD sysexits: usage, bad input, cannot open, software error.
const EXIT = { ok: 0, usage: 64, dataErr: 65, noInput: 66, software: 70 };

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (command === undefined || command === '-h' || command === '--help' || command === 'help') {
    console.log(USAGE);
    return command === undefined ? EXIT.usage : EXIT.ok;
  }
  if (command === '--version' || command === 'version') {
    console.log(`sable ${VERSION}`);
    return EXIT.ok;
  }

  const flags = new Set<string>();
  const numbers = new Map<string, number>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--max-steps' || arg === '--gc-threshold') {
      const n = Number(rest[++i]);
      if (!Number.isInteger(n) || n < 0) return usageError(`${arg} needs a non-negative integer`);
      numbers.set(arg, n);
    } else if (arg.startsWith('--')) {
      flags.add(arg);
    } else {
      positional.push(arg);
    }
  }
  const known = new Set(['--gc-stress', '--gc-stats', '--trace']);
  for (const f of flags) if (!known.has(f)) return usageError(`unknown option ${f}`);
  if (positional.length !== 1) return usageError('expected exactly one source file');

  const path = positional[0];
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    console.error(`sable: cannot read '${path}'`);
    return EXIT.noInput;
  }

  switch (command) {
    case 'check': {
      const result = compile(source, path);
      report(result);
      if (hasErrors(result.diagnostics)) return EXIT.dataErr;
      console.error(`${path}: ok`);
      return EXIT.ok;
    }
    case 'disasm': {
      const result = compile(source, path);
      report(result);
      if (!result.program) return EXIT.dataErr;
      console.log(disassemble(result.program));
      return EXIT.ok;
    }
    case 'tokens': {
      const result = compile(source, path);
      for (const t of result.tokens) {
        const { line, col } = result.file.location(t.span.start);
        console.log(`${line}:${col}`.padEnd(8) + t.kind.padEnd(10) + (t.kind === t.text ? '' : JSON.stringify(t.text)));
      }
      return EXIT.ok;
    }
    case 'ast': {
      const result = compile(source, path);
      report(result);
      const strip = (key: string, value: unknown) => (key === 'span' || key === 'nameSpan' || key === 'opSpan' || key === 'ty' || key === 'info' ? undefined : value);
      console.log(JSON.stringify(result.ast, strip, 2));
      return hasErrors(result.diagnostics) ? EXIT.dataErr : EXIT.ok;
    }
    case 'run': {
      const result = run(source, path, {
        write: (line) => process.stdout.write(`${line}\n`),
        gcStress: flags.has('--gc-stress'),
        gcThreshold: numbers.get('--gc-threshold'),
        maxSteps: numbers.get('--max-steps') ?? 0,
        trace: flags.has('--trace') ? (line) => process.stderr.write(`${line}\n`) : undefined,
      });
      report(result);
      if (!result.program) return EXIT.dataErr;
      if (flags.has('--gc-stats') && result.gc) {
        const g = result.gc;
        console.error(
          `gc: ${g.collections} collections, ${g.objectsAllocated} objects allocated, ${g.objectsFreed} freed, ` +
          `${g.liveObjects} live (${g.liveBytes} B), peak ${g.peakBytes} B, ${result.steps} instructions`,
        );
      }
      if (result.runtimeError) {
        console.error(formatRuntimeError(result.runtimeError, path));
        return EXIT.software;
      }
      return EXIT.ok;
    }
  }
  return usageError(`unknown command '${command}'`);
}

function report(result: CompileResult): void {
  const color = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  const sorted = [...result.diagnostics].sort((a: Diagnostic, b: Diagnostic) => a.span.start - b.span.start);
  for (const d of sorted) console.error(`${renderDiagnostic(d, result.file, color)}\n`);
  const errors = sorted.filter((d) => d.severity === 'error').length;
  if (errors > 0) console.error(`${errors} error${errors === 1 ? '' : 's'}`);
}

function usageError(message: string): number {
  console.error(`sable: ${message}\n\n${USAGE}`);
  return EXIT.usage;
}

process.exitCode = main(process.argv.slice(2));
