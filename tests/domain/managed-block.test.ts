import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { componentId } from '../../src/domain/component-catalog.ts';
import {
  MANAGED_BLOCK_REFUSALS,
  ManagedBlockError,
  beginMarker,
  endMarker,
  findManagedBlock,
  removeManagedBlock,
  spliceManagedBlock,
} from '../../src/domain/managed-block.ts';

const WORKFLOW = componentId('skill', 'workflow');
const TESTING = componentId('skill', 'testing');
const BEGIN = beginMarker(WORKFLOW);
const END = endMarker(WORKFLOW);

/** Run an operation expected to refuse and hand back the typed error for assertion. */
function refusal(run: () => unknown): ManagedBlockError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ManagedBlockError, `expected ManagedBlockError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the managed block to be refused, but it was accepted');
}

describe('managed block markers', () => {
  test('a component id gets one canonical begin/end HTML-comment pair', () => {
    assert.equal(beginMarker(WORKFLOW), '<!-- gentle-mcp:begin skill/workflow -->');
    assert.equal(endMarker(WORKFLOW), '<!-- gentle-mcp:end skill/workflow -->');
  });

  test('the marker of one id is not a marker of another id', () => {
    assert.equal(findManagedBlock(`<!-- gentle-mcp:begin ${TESTING} -->\nx\n<!-- gentle-mcp:end ${TESTING} -->`, WORKFLOW), null);
  });
});

describe('finding a managed block', () => {
  test('a file with no block has no span', () => {
    assert.equal(findManagedBlock('just user bytes\n', WORKFLOW), null);
  });

  test('the span names exactly the two markers and the content between them', () => {
    const text = `pre\n${BEGIN}\nbody\nline two\n${END}\npost`;
    const span = findManagedBlock(text, WORKFLOW);
    assert.ok(span !== null);
    assert.equal(span.id, WORKFLOW);
    assert.equal(text.slice(span.begin, span.contentStart), BEGIN);
    assert.equal(text.slice(span.contentStart, span.contentEnd), '\nbody\nline two\n');
    assert.equal(text.slice(span.contentEnd, span.end), END);
  });

  test('two different ids nest without being each other\'s markers', () => {
    const text = `${BEGIN}\n${beginMarker(TESTING)}\ninner\n${endMarker(TESTING)}\n${END}`;
    const outer = findManagedBlock(text, WORKFLOW);
    assert.ok(outer !== null);
    assert.equal(outer.begin, 0);
    assert.equal(outer.end, text.length);
    assert.ok(findManagedBlock(text, TESTING) !== null);
  });
});

describe('splicing a managed block', () => {
  test('an empty file receives the block alone', () => {
    assert.equal(spliceManagedBlock('', WORKFLOW, 'hello'), `${BEGIN}\nhello\n${END}`);
  });

  test('content without a trailing newline keeps its bytes and gains one separator line', () => {
    const original = '# Notes\nno final newline';
    const spliced = spliceManagedBlock(original, WORKFLOW, 'managed');
    assert.ok(spliced.startsWith(original + '\n'), 'user bytes stay a prefix, one separator line follows them');
    assert.ok(spliced.includes(`${BEGIN}\nmanaged\n${END}`));
  });

  test('content with a trailing newline is kept exactly and the block follows it', () => {
    const original = 'user text\n';
    const spliced = spliceManagedBlock(original, WORKFLOW, 'managed');
    assert.ok(spliced.startsWith(original));
    assert.ok(spliced.endsWith('\n'), 'the trailing-newline property is preserved');
  });

  test('an existing block is replaced and prefix and suffix survive byte for byte', () => {
    const original = `before\n${BEGIN}\nold body\n${END}\nafter\n`;
    const spliced = spliceManagedBlock(original, WORKFLOW, 'new body');
    assert.equal(spliced, `before\n${BEGIN}\nnew body\n${END}\nafter\n`);
    const before = findManagedBlock(original, WORKFLOW);
    const after = findManagedBlock(spliced, WORKFLOW);
    assert.ok(before !== null && after !== null);
    assert.equal(spliced.slice(0, after.begin), original.slice(0, before.begin));
    assert.equal(spliced.slice(after.end), original.slice(before.end));
  });

  test('a loosely written marker pair is normalized to the canonical form', () => {
    const loose = `<!--gentle-mcp:begin ${WORKFLOW}-->\nbody\n<!--  gentle-mcp:end   ${WORKFLOW}  -->`;
    assert.equal(spliceManagedBlock(loose, WORKFLOW, 'body'), `${BEGIN}\nbody\n${END}`);
  });

  test('splicing the same content twice returns the same bytes', () => {
    const once = spliceManagedBlock('x\n', WORKFLOW, 'body');
    assert.equal(spliceManagedBlock(once, WORKFLOW, 'body'), once);
  });

  test('content with its own newlines becomes one line per line', () => {
    const spliced = spliceManagedBlock('', WORKFLOW, 'one\ntwo\nthree');
    assert.equal(spliced, `${BEGIN}\none\ntwo\nthree\n${END}`);
  });

  test('trailing line breaks in the content collapse to the one before the end marker', () => {
    assert.equal(spliceManagedBlock('', WORKFLOW, 'body\n\n'), `${BEGIN}\nbody\n${END}`);
    assert.equal(spliceManagedBlock('', WORKFLOW, ''), `${BEGIN}\n${END}`);
  });

  test('a CRLF file keeps CRLF inside the block and never rewrites outside bytes', () => {
    const original = 'first\r\nsecond\r\n';
    const spliced = spliceManagedBlock(original, WORKFLOW, 'a\nb');
    assert.ok(spliced.startsWith(original), 'bytes before the block are untouched');
    assert.ok(spliced.endsWith('\r\n'), 'the file keeps its trailing CRLF');
    assert.ok(spliced.includes(`${BEGIN}\r\na\r\nb\r\n${END}`), 'the block uses the file dominant CRLF');
    assert.ok(!/(?<!\r)\n/.test(spliced), 'no bare LF is introduced into a CRLF file');
  });

  test('a CRLF block in the middle keeps the CRLF suffix byte for byte', () => {
    const original = `pre\r\n${BEGIN}\r\nold\r\n${END}\r\npost\r\n`;
    const spliced = spliceManagedBlock(original, WORKFLOW, 'new');
    assert.ok(spliced.startsWith('pre\r\n'));
    assert.ok(spliced.endsWith('\r\npost\r\n'));
    assert.ok(spliced.includes(`${BEGIN}\r\nnew\r\n${END}`));
  });

  test('an LF file keeps LF inside the block', () => {
    const spliced = spliceManagedBlock('first\nsecond\n', WORKFLOW, 'a\nb');
    assert.ok(spliced.includes(`${BEGIN}\na\nb\n${END}`));
    assert.ok(!spliced.includes('\r'), 'no CR is introduced into an LF file');
  });

  test('two different ids coexist and a splice touches only its own block', () => {
    const both = spliceManagedBlock(spliceManagedBlock('header\n', WORKFLOW, 'workflow body'), TESTING, 'testing body');
    const workflowBefore = findManagedBlock(both, WORKFLOW);
    const replaced = spliceManagedBlock(both, TESTING, 'testing body v2');
    const workflowAfter = findManagedBlock(replaced, WORKFLOW);
    assert.ok(workflowBefore !== null && workflowAfter !== null);
    assert.equal(replaced.slice(0, workflowAfter.end), both.slice(0, workflowBefore.end));
    assert.ok(replaced.includes(`${beginMarker(TESTING)}\ntesting body v2\n${endMarker(TESTING)}`));
  });
});

describe('removing a managed block', () => {
  test('removing what a splice wrote restores the original bytes', () => {
    for (const original of ['', 'no newline', 'with newline\n', 'crlf line\r\n']) {
      const spliced = spliceManagedBlock(original, WORKFLOW, 'body\nline two');
      const removal = removeManagedBlock(spliced, WORKFLOW);
      assert.equal(removal.removed, true, `expected a removal for ${JSON.stringify(original)}`);
      assert.equal(removal.text, original, `expected the original bytes back for ${JSON.stringify(original)}`);
    }
  });

  test('a file without the block is unchanged and reports removed=false', () => {
    const original = 'user bytes\n';
    assert.deepEqual(removeManagedBlock(original, WORKFLOW), { text: original, removed: false });
  });

  test('a block between two lines is removed as whole lines, leaving no blank line', () => {
    const original = `before\n${BEGIN}\nbody\n${END}\nafter\n`;
    assert.equal(removeManagedBlock(original, WORKFLOW).text, 'before\nafter\n');
  });

  test('two ids coexist and removing one leaves the other byte-identical', () => {
    const workflowOnly = spliceManagedBlock('', WORKFLOW, 'w');
    const both = spliceManagedBlock(workflowOnly, TESTING, 't');
    const remaining = removeManagedBlock(both, TESTING).text;
    assert.equal(remaining, workflowOnly);
    assert.equal(findManagedBlock(remaining, TESTING), null);
  });

  test('CRLF bytes outside the block survive a removal', () => {
    const original = `pre\r\n${BEGIN}\r\nbody\r\n${END}\r\npost\r\n`;
    assert.equal(removeManagedBlock(original, WORKFLOW).text, 'pre\r\npost\r\n');
  });
});

describe('malformed ownership refuses instead of editing', () => {
  test('a second complete block for the same id refuses as duplicate_begin', () => {
    const doubled = `${BEGIN}\none\n${END}\n${BEGIN}\ntwo\n${END}`;
    const error = refusal(() => spliceManagedBlock(doubled, WORKFLOW, 'x'));
    assert.equal(error.code, 'duplicate_begin');
    assert.equal(error.componentId, WORKFLOW);
    assert.match(error.message, /^duplicate_begin: /);
  });

  test('an end marker before its begin refuses as end_before_begin', () => {
    const error = refusal(() => findManagedBlock(`${END}\n${BEGIN}`, WORKFLOW));
    assert.equal(error.code, 'end_before_begin');
    assert.equal(error.componentId, WORKFLOW);
  });

  test('a begin with no end refuses as unterminated_begin', () => {
    const error = refusal(() => spliceManagedBlock(`${BEGIN}\nhalf written`, WORKFLOW, 'x'));
    assert.equal(error.code, 'unterminated_begin');
  });

  test('a begin inside an open block refuses as nested_begin', () => {
    const error = refusal(() => removeManagedBlock(`${BEGIN}\n${BEGIN}\nx\n${END}`, WORKFLOW));
    assert.equal(error.code, 'nested_begin');
  });

  test('the refusal set is closed', () => {
    assert.deepEqual([...MANAGED_BLOCK_REFUSALS], [
      'duplicate_begin',
      'end_before_begin',
      'unterminated_begin',
      'nested_begin',
    ]);
  });
});
