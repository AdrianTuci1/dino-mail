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
 *
 * Resource limits are part of the framing: one command line is capped
 * (`maxLineLength`, default 128 KiB) and literals above `maxLiteral` are refused
 * at their `{n}` marker before any bytes are retained. The literal cap can be
 * raised by the connection after authentication (`setMaxLiteral`) so APPEND can
 * carry a message while pre-auth commands stay tiny. A refused line/literal
 * stops parsing (`BAD_LINE` / `BAD_LITERAL` command) and the caller closes the
 * socket; no bytes after the rejected frame are ever dispatched as commands.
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

/** Maximum nesting of parenthesized argument lists; deeper input is rejected as malformed. */
export const MAX_LIST_DEPTH = 64;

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
export function tokenizeSegment(text: string, maxDepth: number = MAX_LIST_DEPTH): ImapArg[] {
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

  const parseArg = (depth: number): ImapArg => {
    const ch = text.charAt(pos);
    if (ch === '(') {
      if (depth >= maxDepth) throw new Error('IMAP list nesting too deep');
      pos++;
      const items: ImapArg[] = [];
      for (;;) {
        skipSpace();
        if (pos >= text.length) break;
        if (text.charAt(pos) === ')') {
          pos++;
          break;
        }
        items.push(parseArg(depth + 1));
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
    tokens.push(parseArg(0));
  }
  return tokens;
}

/** Default limit for one physical command line (bytes, excluding CRLF). */
export const DEFAULT_MAX_LINE_LENGTH = 128 * 1024;
/**
 * Default post-authentication literal limit (32 MiB). APPEND bodies above this
 * are rejected with BAD before any bytes are retained; normal messages (the
 * SMTP/submission listeners accept 25 MiB) stay well below it.
 */
export const DEFAULT_MAX_LITERAL = 32 * 1024 * 1024;

export interface ImapCommandReaderOptions {
  /** Maximum physical command line length in bytes (default 128 KiB). */
  maxLineLength?: number;
  /** Maximum literal size accepted at the moment (default 32 MiB). */
  maxLiteral?: number;
}

/** Only a conservative atom is echoed back as a tag in an untagged-on-error reply. */
function safeTag(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  return /^[A-Za-z0-9._+=-]{1,64}$/.test(value) ? value : null;
}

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
  private ended = false;
  private readonly maxLineLength: number;
  private maxLiteral: number;

  constructor(options: ImapCommandReaderOptions = {}) {
    const lineLimit = options.maxLineLength;
    const literalLimit = options.maxLiteral;
    this.maxLineLength =
      typeof lineLimit === 'number' && Number.isInteger(lineLimit) && lineLimit > 0
        ? lineLimit
        : DEFAULT_MAX_LINE_LENGTH;
    this.maxLiteral =
      typeof literalLimit === 'number' && Number.isInteger(literalLimit) && literalLimit > 0
        ? literalLimit
        : DEFAULT_MAX_LITERAL;
  }

  /**
   * Changes the literal cap for commands parsed from now on. The IMAP connection
   * keeps a small cap before authentication and raises it to the APPEND-sized
   * cap once the session is authenticated.
   */
  setMaxLiteral(bytes: number): void {
    if (Number.isInteger(bytes) && bytes > 0) this.maxLiteral = bytes;
  }

  feed(chunk: Buffer): {commands: ImapCommand[]; continuations: number} {
    const commands: ImapCommand[] = [];
    let continuations = 0;
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);

    for (;;) {
      if (this.ended) break;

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
      if (newline < 0) {
        // No line terminator yet. Reject as soon as the buffered line crosses
        // the cap instead of letting a client grow `pending` without bound. One
        // extra byte is tolerated when it is a CR: the LF of a CRLF pair may
        // arrive in the next TCP chunk for a line exactly at the limit.
        const pendingBytes = this.pending.length;
        const splitCrlf = pendingBytes === this.maxLineLength + 1 && this.pending[pendingBytes - 1] === 0x0d;
        if (pendingBytes > this.maxLineLength && !splitCrlf) {
          this.rejectLine(commands, 'BAD_LINE');
        }
        break;
      }

      let lineEnd = newline;
      if (lineEnd > 0 && this.pending[lineEnd - 1] === 0x0d) lineEnd--;
      if (lineEnd > this.maxLineLength) {
        // Oversized command line: drop what we buffered, refuse, and let the
        // connection close (the caller sends BAD and ends the socket). Parsing
        // stops here so bytes after the bad line are never treated as commands.
        this.rejectLine(commands, 'BAD_LINE');
        break;
      }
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
        try {
          this.appendTokens(tokenizeSegment(literal.before));
        } catch {
          // Pathological nesting (see MAX_LIST_DEPTH): refuse as malformed
          // rather than letting the tokenizer/regex recursion exhaust the stack.
          this.rejectLine(commands, 'BAD_PARSE');
          break;
        }
        if (literal.size > this.maxLiteral) {
          // Refuse before retaining any literal bytes. The connection closes
          // after the tagged BAD (see imap.ts), so the stream is never
          // desynchronised by bytes the client may already have pipelined.
          const tag = safeTag(this.tokens[0]?.text);
          this.pending = Buffer.alloc(0);
          this.tokens = [];
          this.ended = true;
          commands.push({tokens: [{text: 'BAD_LITERAL'}, ...(tag ? [{text: tag}] : [])]});
          break;
        }
        this.literalRemaining = literal.size;
        if (!literal.plus) continuations++;
        continue;
      }

      try {
        this.appendTokens(tokenizeSegment(line));
      } catch {
        this.rejectLine(commands, 'BAD_PARSE');
        break;
      }
      this.finishCommand(commands);
    }

    return {commands, continuations};
  }

  private appendTokens(tokens: ImapArg[]): void {
    for (const token of tokens) this.tokens.push(token);
  }

  /** Stops parsing and asks the caller to answer BAD + close (no stream recovery). */
  private rejectLine(commands: ImapCommand[], code: 'BAD_LINE' | 'BAD_PARSE'): void {
    this.pending = Buffer.alloc(0);
    this.tokens = [];
    this.ended = true;
    commands.push({tokens: [{text: code}]});
  }

  private finishCommand(commands: ImapCommand[]): void {
    if (this.tokens.length > 0) commands.push({tokens: this.tokens});
    this.tokens = [];
  }
}
