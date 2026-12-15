/**
 * Runs each program in bench/programs and reports wall time and VM statistics.
 * Usage: npm run bench [-- name-filter]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/sable.ts';

const dir = fileURLToPath(new URL('./programs', import.meta.url));
const filter = process.argv[2] ?? '';
const rows: string[][] = [['program', 'output', 'time (ms)', 'instructions', 'Minstr/s', 'GCs', 'peak heap']];

for (const file of readdirSync(dir).filter((f) => f.endsWith('.sb') && f.includes(filter)).sort()) {
  const source = readFileSync(join(dir, file), 'utf8');
  const start = performance.now();
  const r = run(source, file, { maxSteps: 0 });
  const ms = performance.now() - start;
  if (!r.program || r.runtimeError) {
    console.error(`${file}: failed`, r.diagnostics.map((d) => d.message), r.runtimeError?.message);
    process.exitCode = 1;
    continue;
  }
  rows.push([
    file,
    r.output.join(' / '),
    ms.toFixed(0),
    r.steps === 0 ? '-' : String(r.steps),
    r.steps === 0 ? '-' : (r.steps / ms / 1000).toFixed(1),
    String(r.gc?.collections ?? 0),
    `${((r.gc?.peakBytes ?? 0) / 1024 / 1024).toFixed(1)} MiB`,
  ]);
}

const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
for (const r of rows) console.log(r.map((cell, c) => cell.padEnd(widths[c])).join('  '));
