/**
 * RFC 3501 BODYSTRUCTURE construction.
 *
 * Supports text/plain, text/html, multipart/alternative (and other multipart
 * types), plus attachments and embedded message/rfc822 parts. Unparseable
 * entities degrade to a text/plain body so clients always get a usable answer.
 */

import {bodyLineCount, bodySize, type MimePart, type ParsedMessage} from './mime.js';
import {buildEnvelope, imapString} from './envelope.js';

function formatParams(params: Array<[string, string]>): string {
  if (params.length === 0) return 'NIL';
  return `(${params.map(([key, value]) => `${imapString(key)} ${imapString(value)}`).join(' ')})`;
}

function baseFields(part: MimePart): string {
  return [
    imapString(part.type),
    imapString(part.subtype),
    formatParams(part.params),
    imapString(part.id),
    imapString(part.description),
    imapString(part.encoding),
    String(bodySize(part)),
  ].join(' ');
}

function formatMultipart(part: MimePart, extensions: boolean): string {
  const children = part.children ?? [];
  const rendered = children.map(child => formatPart(child, extensions)).join('');
  // Multipart body: 1*body SP media-subtype [SP body-ext-mpart]
  let value = `(${rendered}${imapString(part.subtype)}`;
  if (extensions) {
    value += ` ${formatParams(part.params)}`;
    if (part.disposition) {
      value += ` ${imapString(part.disposition.type)} ${formatParams(part.disposition.params)}`;
    } else {
      value += ' NIL';
    }
    value += ' NIL NIL';
  }
  return `${value})`;
}

function formatText(part: MimePart): string {
  return `(${baseFields(part)} ${bodyLineCount(part)})`;
}

function formatMessage(part: MimePart, extensions: boolean): string {
  const embedded = part.children?.[0];
  if (!embedded) {
    const copy: MimePart = {...part, type: 'APPLICATION', subtype: 'OCTET-STREAM', children: null};
    return `(${baseFields(copy)} ${bodyLineCount(part)})`;
  }
  const envelope = buildEnvelope({raw: part.raw, root: embedded});
  const structure = formatPart(embedded, extensions);
  return `(${baseFields(part)} ${envelope} ${structure} ${bodyLineCount(embedded)})`;
}

/** Renders one body part. `extensions` adds BODYSTRUCTURE-only extension data. */
export function formatPart(part: MimePart, extensions: boolean): string {
  if (part.type === 'MULTIPART' && part.children && part.children.length > 0) {
    return formatMultipart(part, extensions);
  }
  if (part.type === 'TEXT') return formatText(part);
  if (part.type === 'MESSAGE' && part.subtype === 'RFC822') return formatMessage(part, extensions);
  // Any other media type: non-text basic body (no line count).
  return `(${baseFields(part)})`;
}

/** BODYSTRUCTURE (with extension data). */
export function buildBodyStructure(parsed: ParsedMessage): string {
  return formatPart(parsed.root, true);
}

/** BODY (without extension data). */
export function buildBody(parsed: ParsedMessage): string {
  return formatPart(parsed.root, false);
}
