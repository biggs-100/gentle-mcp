import type { ComponentId } from './component-catalog.js';

/**
 * Managed-region ownership for files setup shares with the user (feature
 * 0081, step 6a of the installer ecosystem): one component's content lives
 * between an HTML-comment begin/end marker pair, and every operation here is
 * pure string math - no disk, clock or network.
 *
 * The markers are the ownership proof: bytes outside the span are the user's
 * and are never rewritten, while the span itself is canonicalized on every
 * splice so two writers produce the same block. Malformed ownership - a
 * duplicated, nested, unterminated or reversed marker pair - is refused,
 * never repaired by guessing.
 */

/** The product prefix every managed marker carries. */
const MARKER_NAMESPACE = 'gentle-mcp';

/** The begin marker line for one component, in the canonical form. */
export function beginMarker(id: ComponentId): string {
  return '<!-- ' + MARKER_NAMESPACE + ':begin ' + id + ' -->';
}

/** The end marker line for one component, in the canonical form. */
export function endMarker(id: ComponentId): string {
  return '<!-- ' + MARKER_NAMESPACE + ':end ' + id + ' -->';
}

/**
 * Offsets (UTF-16 code units, the index JavaScript strings expose) of one
 * managed block. `contentStart`/`contentEnd` bound the bytes between the
 * markers - the only bytes a splice rewrites.
 */
export interface ManagedBlockSpan {
  readonly id: ComponentId;
  /** First character of the begin marker. */
  readonly begin: number;
  /** First character after the begin marker. */
  readonly contentStart: number;
  /** First character of the end marker. */
  readonly contentEnd: number;
  /** First character after the end marker. */
  readonly end: number;
}

/** The outcome of removing one managed block. */
export interface ManagedBlockRemoval {
  readonly text: string;
  readonly removed: boolean;
}

/**
 * The closed set of ownership refusals: every malformed marker layout this
 * module can name. Each one means the file's ownership is ambiguous, and no
 * command can honestly decide it - only the person who wrote it knows.
 */
export const MANAGED_BLOCK_REFUSALS = [
  // refusal:by-design operator-knowledge: only the operator knows which of the two blocks to keep
  'duplicate_begin',
  // refusal:by-design operator-knowledge: the intended order is the editor's intent, not something the bytes reveal
  'end_before_begin',
  // refusal:by-design operator-knowledge: half-written ownership can only be completed by its author
  'unterminated_begin',
  // refusal:by-design operator-knowledge: only the operator knows which nested begin was meant
  'nested_begin',
] as const;

export type ManagedBlockRefusal = (typeof MANAGED_BLOCK_REFUSALS)[number];

/**
 * A typed ownership refusal, in the domain's closed-set style. The message is
 * a static sentence - the refusal wording is a stable contract, not an
 * interpolation - and `componentId` carries the exact id a caller can act on.
 * The message keeps the code as its prefix (`duplicate_begin: ...`) so a
 * caller that only forwards `message` still names the refusal.
 */
export class ManagedBlockError extends Error {
  readonly code: ManagedBlockRefusal;
  readonly componentId: ComponentId;

  constructor(code: ManagedBlockRefusal, componentId: ComponentId, detail: string) {
    super(code + ': ' + detail);
    this.name = 'ManagedBlockError';
    this.code = code;
    this.componentId = componentId;
  }
}

interface MarkerHit {
  readonly kind: 'begin' | 'end';
  readonly start: number;
  readonly end: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Every begin/end marker occurrence for one id, in file order. Inner
 * whitespace is tolerated (`[ \t]` only, so a marker never matches across
 * lines) because a hand-edited marker is still ownership evidence; the
 * canonical form is what a splice writes back.
 */
function markerHits(text: string, id: ComponentId): MarkerHit[] {
  const pattern = new RegExp(
    '<!--[ \\t]*' + escapeRegExp(MARKER_NAMESPACE) + ':(begin|end)[ \\t]+' + escapeRegExp(id) + '[ \\t]*-->',
    'g',
  );
  const hits: MarkerHit[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    hits.push({ kind: match[1] === 'begin' ? 'begin' : 'end', start: match.index, end: match.index + match[0].length });
  }
  return hits;
}

/**
 * Locate one component's managed block, or null when the file carries none.
 * Exactly one complete begin/end pair must exist: a second begin (nested or
 * after a complete block), an end with no open begin, or an unclosed begin is
 * refused with `ManagedBlockError` - never resolved by picking one.
 */
export function findManagedBlock(existing: string, id: ComponentId): ManagedBlockSpan | null {
  let open: MarkerHit | null = null;
  let found: ManagedBlockSpan | null = null;
  for (const hit of markerHits(existing, id)) {
    if (hit.kind === 'begin') {
      if (open !== null) {
        // refusal:by-design operator-knowledge: only the operator knows which nested begin was meant
        throw new ManagedBlockError('nested_begin', id, 'a begin marker appears inside an already open block for the same id');
      }
      if (found !== null) {
        // refusal:by-design operator-knowledge: only the operator knows which of the two blocks to keep
        throw new ManagedBlockError('duplicate_begin', id, 'the file carries more than one managed block for this id');
      }
      open = hit;
      continue;
    }
    if (open === null) {
      // refusal:by-design operator-knowledge: the intended order is the editor's intent, not something the bytes reveal
      throw new ManagedBlockError('end_before_begin', id, 'an end marker appears with no open begin marker');
    }
    found = { id, begin: open.start, contentStart: open.end, contentEnd: hit.start, end: hit.end };
    open = null;
  }
  if (open !== null) {
    // refusal:by-design operator-knowledge: half-written ownership can only be completed by its author
    throw new ManagedBlockError('unterminated_begin', id, 'a begin marker has no matching end marker');
  }
  return found;
}

/**
 * The file's dominant line ending: CRLF only when it outnumbers bare LF. A
 * file with no line ending has no evidence, so LF is the neutral default.
 * Only CRLF and LF are recognized; a lone CR is content.
 */
function dominantLineEnding(text: string): '\n' | '\r\n' {
  let crlf = 0;
  let lf = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue;
    if (index > 0 && text[index - 1] === '\r') crlf += 1;
    else lf += 1;
  }
  return crlf > lf ? '\r\n' : '\n';
}

function endsWithLineEnding(text: string): boolean {
  return text.endsWith('\n') || text.endsWith('\r');
}

/**
 * The canonical block bytes: one marker line, the content lines, one marker
 * line. Content line endings are normalized to the file's dominant ending and
 * trailing line breaks collapse to the single one before the end marker, so
 * the same content always renders the same bytes (idempotence).
 */
function renderBlock(id: ComponentId, content: string, eol: '\n' | '\r\n'): string {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const body = lines.length === 0 ? '' : lines.join(eol) + eol;
  return beginMarker(id) + eol + body + endMarker(id);
}

/**
 * Write one component's content into a file, touching only its managed block:
 * an existing block is replaced (markers canonicalized, bytes outside the
 * span untouched); a missing one is appended after exactly one separator line
 * when the user content does not end with one. The file's trailing-newline
 * property is preserved - the block ends with a line ending only when the
 * original did. Splicing the same content twice returns the same bytes.
 */
export function spliceManagedBlock(existing: string, id: ComponentId, content: string): string {
  const eol = dominantLineEnding(existing);
  const block = renderBlock(id, content, eol);
  const span = findManagedBlock(existing, id);
  if (span !== null) return existing.slice(0, span.begin) + block + existing.slice(span.end);
  const separator = existing.length > 0 && !endsWithLineEnding(existing) ? eol : '';
  const terminator = endsWithLineEnding(existing) ? eol : '';
  return existing + separator + block + terminator;
}

/**
 * Remove one component's managed block (markers included) and nothing else.
 * A file without the block is returned unchanged with `removed: false`. The
 * line ending that terminates the block goes with it - or, for a block at end
 * of file with none after it, the separator before it - so removing what a
 * splice wrote restores the original bytes; every other byte is preserved.
 */
export function removeManagedBlock(existing: string, id: ComponentId): ManagedBlockRemoval {
  const span = findManagedBlock(existing, id);
  if (span === null) return { text: existing, removed: false };
  let start = span.begin;
  let end = span.end;
  if (existing.startsWith('\r\n', end)) end += 2;
  else if (existing.startsWith('\n', end) || existing.startsWith('\r', end)) end += 1;
  else if (end === existing.length) {
    if (start >= 2 && existing.startsWith('\r\n', start - 2)) start -= 2;
    else if (start > 0 && (existing[start - 1] === '\n' || existing[start - 1] === '\r')) start -= 1;
  }
  return { text: existing.slice(0, start) + existing.slice(end), removed: true };
}
