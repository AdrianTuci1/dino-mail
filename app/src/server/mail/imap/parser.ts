/**
 * IMAP command reader and argument tokenizer.
 *
 * IMAP commands are line oriented, but arguments may be *literals*: after the
 * `{n}` marker at the end of a line the server must prompt with `+ ` and then
 * read exactly `n` raw bytes. That means a command is only complete once every
 * literal has arrived, and the bytes after a literal are a continuation of the
 * same command line. This reader implements that framing.
 *
 * Commands are tokenized into a small tree: atoms/quoted strings become
 * `{text}`, parenthesized lists become `{text: '', list: [...]}` and literals
 * become `{text: '', literal: Buffer}`.
 */

export interface ImapArg {
  /** Atom or quoted-string text. Empty for literals and lists. */
  text: string;
  /** Raw literal payload when the argument was a `{n}` literal. */
  literal?: Buffer;
  /** Parenthesized list members. */
  list?: ImapArg[];
}

export interface ImapCommand {
  tokens: ImapArg[];
}

/** True when the argument carries literal bytes. */
export function isLiteral(arg: ImapArg): boolean {
  return arg.literal !== undefined;
}

/** Text of an argument: atom/quoted text, or a literal decoded as UTF-8; '' for lists. */
export function argText(arg: ImapArg | undefined): string {
  if (!arg) return '';
  if (arg.literal !== undefined) return arg.literal.toString('utf8');
  return arg.text;
}

/** Case-insensitive comparison of an argument against an atom. */
export function argIs(arg: ImapArg | undefined, value: string): boolean {
  return arg !== undefined && arg.list === undefined && arg.literal === undefined && arg.text.toUpperCase() === value.toUpperCase();
}

const WHITESPACE = new Set([' ', '\t']);

/** Locates a literal marker at the very end of a line, outside quoted strings. */
function trailingLiteral(line: string): {before: string; size: number; plus: boolean} | null {
  const match = /\{(\d+)(\+)?\}$/.exec(line);
  if (!match) return null;
  const start = match.index;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < start; i++) {
    const ch = line.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') quoted = !quoted;
  }
  if (quoted) return null;
  return {before: line.slice(0, start), size: Number(match[1] ?? '0'), plus: match[2] !== undefined};
}

/**
 * Tokenizes one physical command line (without its CRLF). `BODY[...]` atoms are
 * kept as a single token even though the section may contain spaces and
 * parentheses (e.g. `BODY.PEEK[HEADER.FIELDS (FROM TO CC)]`).
 */
export function tokenizeSegment(text: string): ImapArg[] {
  let pos = 0;

  const skipSpace = () => {
    while (pos < text.length && WHITESPACE.has(text.charAt(pos))) pos++;
  };

  const parseQuoted = (): string => {
    pos++; // opening quote
    let value = '';
    while (pos < text.length) {
      const ch = text.charAt(pos);
      pos++;
      if (ch === '\\' && pos < text.length) {
        value += text.charAt(pos);
        pos++;
        continue;
      }
      if (ch === '"') break;
      value += ch;
    }
    return value;
  };

  const parseBracket = (): string => {
    let value = '';
    let depth = 0;
    while (pos < text.length) {
      const ch = text.charAt(pos);
      value += ch;
      pos++;
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) break;
      }
    }
    return value;
  };

  const parseArg = (): ImapArg => {
    const ch = text.charAt(pos);
    if (ch === '(') {
      pos++;
      const items: ImapArg[] = [];
      for (;;) {
        skipSpace();
        if (pos >= text.length) break;
        if (text.charAt(pos) === ')') {
          pos++;
          break;
        }
        items.push(parseArg());
      }
      return {text: '', list: items};
    }
    if (ch === '"') return {text: parseQuoted()};

    let atom = '';
    while (pos < text.length) {
      const current = text.charAt(pos);
      if (current === '[') {
        // A section: consume through the matching `]` verbatim.
        atom += parseBracket();
        continue;
      }
      if (WHITESPACE.has(current) || current === '(' || current === ')' || current === '"') break;
      atom += current;
      pos++;
    }
    return {text: atom};
  };

  const tokens: ImapArg[] = [];
  for (;;) {
    skipSpace();
    if (pos >= text.length) break;
    tokens.push(parseArg());
  }
  return tokens;
}

const MAX_LITERAL = 100 * 1024 * 1024;

/**
 * Incremental command reader.
 *
 * Feed the socket chunks in; `feed()` returns the commands that are now fully
 * received plus the number of `+ ` continuation prompts the caller must send
 * (one per literal whose marker was accepted).
 */
export class ImapCommandReader {
  private pending: Buffer = Buffer.alloc(0);
  private tokens: ImapArg[] = [];
  private literalRemaining = 0;
  private literalChunks: Buffer[] = [];
  private skipRemaining = 0;
  private ended = false;

  feed(chunk: Buffer): {commands: ImapCommand[]; continuations: number} {
    const commands: ImapCommand[] = [];
    let continuations = 0;
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);

    for (;;) {
      if (this.ended) break;

      if (this.skipRemaining > 0) {
        const take = Math.min(this.skipRemaining, this.pending.length);
        this.pending = this.pending.subarray(take);
        this.skipRemaining -= take;
        if (this.skipRemaining > 0) break;
        this.tokens = [];
        continue;
      }

      if (this.literalRemaining > 0) {
        const take = Math.min(this.literalRemaining, this.pending.length);
        if (take > 0) {
          this.literalChunks.push(Buffer.from(this.pending.subarray(0, take)));
          this.pending = this.pending.subarray(take);
          this.literalRemaining -= take;
        }
        if (this.literalRemaining > 0) break;
        const literal = Buffer.concat(this.literalChunks);
        this.literalChunks = [];
        this.tokens.push({text: '', literal});
        continue;
      }

      const newline = this.pending.indexOf(0x0a);
      if (newline < 0) break;

      let lineEnd = newline;
      if (lineEnd > 0 && this.pending[lineEnd - 1] === 0x0d) lineEnd--;
      const line = this.pending.subarray(0, lineEnd).toString('utf8');
      this.pending = this.pending.subarray(newline + 1);

      if (line.length === 0) {
        // Empty line: a stray CRLF between commands. Nothing to dispatch unless
        // a literal was already received for a command whose line was blank.
        if (this.tokens.length > 0) this.finishCommand(commands);
        continue;
      }

      const literal = trailingLiteral(line);
      if (literal) {
        this.appendTokens(tokenizeSegment(literal.before));
        if (literal.size > MAX_LITERAL) {
          // Refuse without desyncing: swallow the announced bytes, then BAD.
          this.skipRemaining = literal.size;
          commands.push({tokens: [{text: 'BAD_LITERAL'}]});
          break;
        }
        this.literalRemaining = literal.size;
        if (!literal.plus) continuations++;
        continue;
      }

      this.appendTokens(tokenizeSegment(line));
      this.finishCommand(commands);
    }

    return {commands, continuations};
  }

  private appendTokens(tokens: ImapArg[]): void {
    for (const token of tokens) this.tokens.push(token);
  }

  private finishCommand(commands: ImapCommand[]): void {
    if (this.tokens.length > 0) commands.push({tokens: this.tokens});
    this.tokens = [];
  }
}
