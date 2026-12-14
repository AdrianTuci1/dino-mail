/**
 * A small, allocation-friendly MIME parser on top of the stored raw message.
 *
 * It keeps byte offsets into the original buffer, so BODY[section] fetches can
 * return the exact bytes the sender wrote (headers and bodies are never
 * re-serialized), while ENVELOPE/BODYSTRUCTURE read the parsed header fields.
 */

export interface MimeHeader {
  name: string;
  value: string;
}

export interface MimePart {
  /** Original raw message this part is a view of. */
  raw: Buffer;
  /** Offset of the first header byte. */
  headerStart: number;
  /** Offset just past the blank line that terminates the headers (body start). */
  bodyStart: number;
  /** Offset just past the last body byte. */
  bodyEnd: number;
  headers: MimeHeader[];
  /** Uppercase top-level type, e.g. TEXT / MULTIPART / APPLICATION. */
  type: string;
  /** Uppercase subtype, e.g. PLAIN / HTML / ALTERNATIVE. */
  subtype: string;
  /** Content-Type parameters, original names. */
  params: Array<[string, string]>;
  /** Uppercase Content-Transfer-Encoding. */
  encoding: string;
  id: string | null;
  description: string | null;
  /** Parsed Content-Disposition, if present. */
  disposition: {type: string; params: Array<[string, string]>} | null;
  /** Child parts for multipart entities. */
  children: MimePart[] | null;
}

export interface ParsedMessage {
  raw: Buffer;
  root: MimePart;
}

function hasHeaderBlock(raw: Buffer, start: number, end: number): boolean {
  return raw.subarray(start, end).indexOf(0x3a) >= 0; // ':'
}

/** Finds the end of the header block (offset of the first body byte). */
function findBodyStart(raw: Buffer, start: number, end: number): number {
  const crlfcrlf = raw.indexOf('\r\n\r\n', start, 'latin1');
  const lflf = raw.indexOf('\n\n', start, 'latin1');
  let index = -1;
  let separator = 0;
  if (crlfcrlf >= 0 && crlfcrlf < end && (lflf < 0 || crlfcrlf <= lflf)) {
    index = crlfcrlf;
    separator = 4;
  } else if (lflf >= 0 && lflf < end) {
    index = lflf;
    separator = 2;
  }
  if (index < 0) return end;
  return index + separator;
}

function parseHeaders(raw: Buffer, start: number, bodyStart: number): MimeHeader[] {
  const headers: MimeHeader[] = [];
  const text = raw
    .subarray(start, bodyStart)
    .toString('utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if ((line.startsWith(' ') || line.startsWith('\t')) && headers.length > 0) {
      const last = headers[headers.length - 1];
      if (last) last.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim()});
  }
  return headers;
}

/** Splits `a; b=c; d="e"` into a primary value and parameter pairs. */
function parseStructuredValue(value: string): {main: string; params: Array<[string, string]>} {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quoted && ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      current += ch;
      continue;
    }
    if (ch === ';' && !quoted) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);

  const main = (parts.shift() ?? '').trim();
  const params: Array<[string, string]> = [];
  for (const part of parts) {
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const key = part.slice(0, equals).trim();
    let parameter = part.slice(equals + 1).trim();
    if (parameter.length >= 2 && parameter.startsWith('"') && parameter.endsWith('"')) {
      parameter = parameter.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    if (key) params.push([key, parameter]);
  }
  return {main, params};
}

function headerValue(headers: MimeHeader[], name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === lower) return header.value;
  }
  return undefined;
}

function parsePart(raw: Buffer, start: number, end: number): MimePart {
  const bodyStart = findBodyStart(raw, start, end);
  const headers = parseHeaders(raw, start, bodyStart);
  const contentTypeHeader = headerValue(headers, 'content-type');
  const structured = contentTypeHeader ? parseStructuredValue(contentTypeHeader) : {main: 'text/plain', params: [] as Array<[string, string]>};

  const slash = structured.main.indexOf('/');
  let type = (slash < 0 ? structured.main : structured.main.slice(0, slash)).trim().toUpperCase();
  let subtype = (slash < 0 ? '' : structured.main.slice(slash + 1)).trim().toUpperCase();
  if (!type) type = 'TEXT';
  if (!subtype) subtype = 'PLAIN';

  const part: MimePart = {
    raw,
    headerStart: start,
    bodyStart,
    bodyEnd: end,
    headers,
    type,
    subtype,
    params: structured.params,
    encoding: (headerValue(headers, 'content-transfer-encoding') ?? '7BIT').trim().toUpperCase(),
    id: headerValue(headers, 'content-id') ?? null,
    description: headerValue(headers, 'content-description') ?? null,
    disposition: null,
    children: null,
  };

  const dispositionHeader = headerValue(headers, 'content-disposition');
  if (dispositionHeader) {
    const parsed = parseStructuredValue(dispositionHeader);
    part.disposition = {type: parsed.main.toUpperCase(), params: parsed.params};
  }

  if (type === 'MULTIPART') {
    const boundary = structured.params.find(([key]) => key.toLowerCase() === 'boundary')?.[1];
    if (boundary) {
      const ranges = splitMultipart(raw, bodyStart, end, boundary);
      if (ranges.length > 0) {
        part.children = ranges.map(range => parsePart(raw, range.start, range.end));
      }
    }
    if (!part.children) {
      // Sensible fallback for a broken multipart: present it as plain text.
      type = 'TEXT';
      subtype = 'PLAIN';
      part.type = type;
      part.subtype = subtype;
    }
  } else if (type === 'MESSAGE' && subtype === 'RFC822') {
    if (end > bodyStart && hasHeaderBlock(raw, bodyStart, end)) {
      part.children = [parsePart(raw, bodyStart, end)];
    }
  }

  return part;
}

interface Range {
  start: number;
  end: number;
}

/** Splits a multipart body into the exact byte ranges of its child entities. */
function splitMultipart(raw: Buffer, bodyStart: number, bodyEnd: number, boundary: string): Range[] {
  const delimiter = `--${boundary}`;
  const ranges: Range[] = [];
  let position = bodyStart;
  let partStart = -1;

  while (position < bodyEnd) {
    const newline = raw.indexOf(0x0a, position, 'latin1');
    const lineStop = newline < 0 || newline > bodyEnd ? bodyEnd : newline;
    let contentStop = lineStop;
    if (contentStop > position && raw[contentStop - 1] === 0x0d) contentStop--;
    const line = raw.subarray(position, contentStop).toString('latin1');
    const next = newline < 0 || newline + 1 >= bodyEnd ? bodyEnd : newline + 1;

    if (line === delimiter || line === `${delimiter}--`) {
      if (partStart >= 0) {
        let stop = position;
        if (stop >= 2 && raw[stop - 2] === 0x0d && raw[stop - 1] === 0x0a) stop -= 2;
        else if (stop >= 1 && raw[stop - 1] === 0x0a) stop -= 1;
        ranges.push({start: partStart, end: Math.max(partStart, stop)});
      }
      if (line === `${delimiter}--`) {
        partStart = -1;
        break;
      }
      partStart = next;
    }
    position = next;
  }

  return ranges;
}

/** Parses one complete raw RFC 822 message. */
export function parseMessage(raw: Buffer): ParsedMessage {
  return {raw, root: parsePart(raw, 0, raw.length)};
}

export function findHeader(part: MimePart, name: string): string | undefined {
  return headerValue(part.headers, name);
}

function lineCount(data: Buffer): number {
  if (data.length === 0) return 0;
  let count = 0;
  for (const byte of data) if (byte === 0x0a) count++;
  if (data[data.length - 1] !== 0x0a) count++;
  return count;
}

export function bodyLineCount(part: MimePart): number {
  return lineCount(part.raw.subarray(part.bodyStart, part.bodyEnd));
}

export function bodySize(part: MimePart): number {
  return Math.max(0, part.bodyEnd - part.bodyStart);
}

/** Header block including the terminating blank line (BODY[HEADER]). */
export function headerBlock(part: MimePart): Buffer {
  return part.raw.subarray(part.headerStart, part.bodyStart);
}

/** Body bytes (BODY[TEXT]). */
export function bodyBlock(part: MimePart): Buffer {
  return part.raw.subarray(part.bodyStart, part.bodyEnd);
}

export function fullBlock(part: MimePart): Buffer {
  return part.raw.subarray(part.headerStart, part.bodyEnd);
}

interface HeaderLine {
  start: number;
  end: number; // includes line terminator
  name: string;
}

/** Splits the raw header block into line groups, each resolving to a field name. */
function headerLines(part: MimePart): HeaderLine[] {
  const lines: HeaderLine[] = [];
  let position = part.headerStart;
  let currentName = '';
  let currentStart = -1;
  while (position < part.bodyStart) {
    const newline = part.raw.indexOf(0x0a, position, 'latin1');
    const stop = newline < 0 || newline + 1 > part.bodyStart ? part.bodyStart : newline + 1;
    const contentStop = newline >= 0 && newline < part.bodyStart ? newline : part.bodyStart;
    let textStop = contentStop;
    if (textStop > position && part.raw[textStop - 1] === 0x0d) textStop--;
    const text = part.raw.subarray(position, textStop).toString('utf8');
    if (text.length === 0) {
      position = stop;
      continue;
    }
    if (text.startsWith(' ') || text.startsWith('\t')) {
      // Continuation of the previous field.
      lines.push({start: position, end: stop, name: currentName});
    } else {
      const colon = text.indexOf(':');
      currentName = colon > 0 ? text.slice(0, colon).trim().toUpperCase() : '';
      lines.push({start: position, end: stop, name: currentName});
    }
    position = stop;
  }
  return lines;
}

/** BODY[HEADER.FIELDS (...)] / BODY[HEADER.FIELDS.NOT (...)]. */
export function headerFields(part: MimePart, names: string[], exclude: boolean): Buffer {
  const wanted = new Set(names.map(name => name.trim().toUpperCase()).filter(Boolean));
  const kept: Buffer[] = [];
  for (const line of headerLines(part)) {
    const matches = line.name.length > 0 && wanted.has(line.name);
    if (exclude ? !matches : matches) kept.push(part.raw.subarray(line.start, line.end));
  }
  if (kept.length === 0) return Buffer.from('\r\n');
  const joined = Buffer.concat(kept);
  // A header block always ends with a blank line: the last field's CRLF plus an
  // empty line's CRLF.
  if (joined.length >= 2 && joined[joined.length - 2] === 0x0d && joined[joined.length - 1] === 0x0a) {
    return Buffer.concat([joined, Buffer.from('\r\n')]);
  }
  if (joined.length >= 1 && joined[joined.length - 1] === 0x0a) return Buffer.concat([joined, Buffer.from('\r\n')]);
  return Buffer.concat([joined, Buffer.from('\r\n\r\n')]);
}

/** Resolves a BODY[section] request against a parsed message. */
export function sectionData(parsed: ParsedMessage, section: string): Buffer | null {
  const trimmed = section.trim();
  if (trimmed.length === 0) return parsed.raw;

  const parts = trimmed.split('.');
  let current: MimePart = parsed.root;
  let index = 0;

  // Numeric part path: 1, 2.1, ...
  while (index < parts.length && /^\d+$/.test(parts[index] ?? '')) {
    const number = Number(parts[index]);
    const children = current.children;
    if (!children) {
      // RFC 3501 6.4.5: a non-multipart message has exactly one part, number 1,
      // whose content is the message body.
      if (current === parsed.root && number === 1 && index === parts.length - 1) {
        index++;
        break;
      }
      return null;
    }
    if (number < 1 || number > children.length) return null;
    current = children[number - 1] as MimePart;
    index++;
  }

  // A bare part number addresses the part body; `.MIME` addresses its headers.
  if (index >= parts.length) return bodyBlock(current);

  const rest = parts.slice(index).join('.').toUpperCase();
  if (rest === 'MIME') return headerBlock(current);
  if (rest === 'HEADER') return headerBlock(current);
  if (rest === 'TEXT') return bodyBlock(current);

  const fieldsPrefix = 'HEADER.FIELDS';
  if (rest.startsWith(fieldsPrefix)) {
    const open = rest.indexOf('(');
    const close = rest.lastIndexOf(')');
    if (open < 0 || close < 0) return headerBlock(current);
    const names = rest
      .slice(open + 1, close)
      .split(/\s+/)
      .filter(Boolean);
    return headerFields(current, names, rest.startsWith('HEADER.FIELDS.NOT'));
  }

  return null;
}

function decodeTransferEncoding(data: Buffer, encoding: string): Buffer {
  switch (encoding) {
    case 'BASE64': {
      const text = data.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
      try {
        return Buffer.from(text, 'base64');
      } catch {
        return data;
      }
    }
    case 'QUOTED-PRINTABLE': {
      const text = data.toString('latin1').replace(/=\r?\n/g, '');
      return Buffer.from(text.replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1');
    }
    default:
      return data;
  }
}

/** Best-effort decoded text for a text part (used for drafts' preview text). */
export function decodedText(part: MimePart): string {
  return decodeTransferEncoding(bodyBlock(part), part.encoding).toString('utf8');
}
