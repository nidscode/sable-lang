import type { SourceFile, Span } from './span.ts';

export type Severity = 'error' | 'warning';

export interface Diagnostic {
  severity: Severity;
  message: string;
  span: Span;
  notes: string[];
}

export function error(message: string, span: Span, ...notes: string[]): Diagnostic {
  return { severity: 'error', message, span, notes };
}

export function warning(message: string, span: Span, ...notes: string[]): Diagnostic {
  return { severity: 'warning', message, span, notes };
}

export function hasErrors(diags: readonly Diagnostic[]): boolean {
  return diags.some((d) => d.severity === 'error');
}

/** One-line form: `file:line:col: error: message`. */
export function formatShort(d: Diagnostic, file: SourceFile): string {
  const { line, col } = file.location(d.span.start);
  return `${file.name}:${line}:${col}: ${d.severity}: ${d.message}`;
}

/**
 * Renders a diagnostic with the offending source line and a caret underline:
 *
 *   error: mismatched types: expected int, found string
 *    --> main.sb:3:16
 *     |
 *   3 |   let x: int = "hi";
 *     |                ^^^^
 */
export function renderDiagnostic(d: Diagnostic, file: SourceFile, color = false): string {
  const paint = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const sev = d.severity === 'error' ? '1;31' : '1;33';
  const blue = '1;34';
  const { line, col } = file.location(d.span.start);
  const text = file.lineText(line);
  const pad = ' '.repeat(String(line).length);
  const end = file.location(Math.max(d.span.start, d.span.end));
  const stop = end.line === line ? Math.max(end.col, col + 1) : text.length + 1;
  const width = Math.max(1, stop - col);
  // Keep tabs so the caret lines up with the source as the terminal shows it.
  const lead = text.slice(0, col - 1).replace(/[^\t]/g, ' ');

  const out = [
    `${paint(sev, d.severity)}${paint('1', `: ${d.message}`)}`,
    `${pad}${paint(blue, '-->')} ${file.name}:${line}:${col}`,
    `${pad} ${paint(blue, '|')}`,
    `${paint(blue, String(line))} ${paint(blue, '|')} ${text}`,
    `${pad} ${paint(blue, '|')} ${lead}${paint(sev, '^'.repeat(width))}`,
  ];
  for (const note of d.notes) out.push(`${pad} ${paint(blue, '=')} note: ${note}`);
  return out.join('\n');
}
