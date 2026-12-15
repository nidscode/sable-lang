import { type Diagnostic, error } from './diagnostics.ts';
import type { SourceFile, Span } from './span.ts';

/**
 * Token kinds are plain strings: 'int', 'float', 'string', 'ident', 'eof',
 * every keyword (e.g. 'fn') and every punctuator (e.g. '->').
 */
export interface Token {
  kind: string;
  text: string;
  span: Span;
  value?: number | string;
}

export const KEYWORDS = new Set([
  'fn', 'let', 'var', 'struct', 'if', 'else', 'while', 'for', 'in',
  'return', 'break', 'continue', 'true', 'false',
]);

const TWO_CHAR = new Set(['..', '->', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=']);
const ONE_CHAR = new Set('(){}[],.:;+-*/%!=<>'.split(''));
export const INT_MAX = 2147483647;

const isDigit = (c: string) => c >= '0' && c <= '9';
const isHex = (c: string) => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
const isIdentStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdentPart = (c: string) => isIdentStart(c) || isDigit(c);

export function lex(file: SourceFile, diags: Diagnostic[]): Token[] {
  const src = file.text;
  const tokens: Token[] = [];
  let i = 0;

  const ch = (k: number) => (k < src.length ? src[k] : '\0');
  const push = (kind: string, start: number, value?: number | string) => {
    tokens.push({ kind, text: src.slice(start, i), span: { start, end: i }, value });
  };

  function lexNumber(): void {
    const start = i;
    while (isDigit(ch(i)) || ch(i) === '_') i++;
    let isFloat = false;
    if (ch(i) === '.' && isDigit(ch(i + 1))) {
      isFloat = true;
      i++;
      while (isDigit(ch(i)) || ch(i) === '_') i++;
    }
    if ((ch(i) === 'e' || ch(i) === 'E') &&
        (isDigit(ch(i + 1)) || ((ch(i + 1) === '+' || ch(i + 1) === '-') && isDigit(ch(i + 2))))) {
      isFloat = true;
      i += 2;
      while (isDigit(ch(i))) i++;
    }
    if (isIdentStart(ch(i))) {
      while (isIdentPart(ch(i))) i++;
      diags.push(error(`invalid number literal '${src.slice(start, i)}'`, { start, end: i }));
      push(isFloat ? 'float' : 'int', start, 0);
      return;
    }
    const digits = src.slice(start, i).replace(/_/g, '');
    if (isFloat) {
      push('float', start, parseFloat(digits));
      return;
    }
    const value = Number(digits);
    if (value > INT_MAX) {
      diags.push(error(`integer literal is too large (the maximum int is ${INT_MAX})`, { start, end: i },
        'write it as a float literal (e.g. 3000000000.0) if you need a larger number'));
    }
    push('int', start, value > INT_MAX ? 0 : value);
  }

  function lexString(): void {
    const start = i;
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= src.length || src[i] === '\n') {
        diags.push(error('unterminated string literal', { start, end: i }));
        break;
      }
      const c = src[i];
      if (c === '"') {
        i++;
        break;
      }
      if (c !== '\\') {
        out += c;
        i++;
        continue;
      }
      const esc = ch(i + 1);
      const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"' };
      if (esc in simple) {
        out += simple[esc];
        i += 2;
      } else if (esc === 'u' && ch(i + 2) === '{') {
        let j = i + 3;
        while (isHex(ch(j))) j++;
        const hex = src.slice(i + 3, j);
        const code = parseInt(hex, 16);
        if (ch(j) !== '}' || hex.length === 0 || hex.length > 6 || code > 0x10ffff) {
          diags.push(error('invalid unicode escape; expected \\u{XXXX}', { start: i, end: Math.min(j + 1, src.length) }));
          i = ch(j) === '}' ? j + 1 : j;
        } else {
          out += String.fromCodePoint(code);
          i = j + 1;
        }
      } else {
        diags.push(error(`unknown escape sequence '\\${esc}'`, { start: i, end: i + 2 },
          'supported escapes: \\n \\t \\r \\0 \\\\ \\" \\u{...}'));
        i += 2;
      }
    }
    push('string', start, out);
  }

  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++;
      continue;
    }
    if (c === '/' && ch(i + 1) === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && ch(i + 1) === '*') {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        if (src[i] === '/' && ch(i + 1) === '*') { depth++; i += 2; }
        else if (src[i] === '*' && ch(i + 1) === '/') { depth--; i += 2; }
        else i++;
      }
      if (depth > 0) diags.push(error('unterminated block comment', { start, end: start + 2 }));
      continue;
    }
    const start = i;
    if (isDigit(c)) {
      lexNumber();
      continue;
    }
    if (isIdentStart(c)) {
      while (isIdentPart(ch(i))) i++;
      const word = src.slice(start, i);
      push(KEYWORDS.has(word) ? word : 'ident', start);
      continue;
    }
    if (c === '"') {
      lexString();
      continue;
    }
    if (src.startsWith('..=', i)) {
      i += 3;
      push('..=', start);
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR.has(two)) {
      i += 2;
      push(two, start);
      continue;
    }
    if (ONE_CHAR.has(c)) {
      i++;
      push(c, start);
      continue;
    }
    if (c === '&' || c === '|') {
      // Recover as the logical operator so the parser does not cascade.
      i++;
      diags.push(error(`unexpected character '${c}' (did you mean '${c}${c}'?)`, { start, end: i }));
      push(c + c, start);
      continue;
    }
    const cp = src.codePointAt(i) ?? 0;
    i += cp > 0xffff ? 2 : 1;
    diags.push(error(`unexpected character '${String.fromCodePoint(cp)}'`, { start, end: i }));
  }
  tokens.push({ kind: 'eof', text: '', span: { start: src.length, end: src.length } });
  return tokens;
}
