// Refusal-wording ratchet (ADR 0050): fail the suite on refusal wording
// drift against a frozen baseline. The sibling of the dead-code ratchet
// (ADR 0047 (c)), modeled on gentle-ai's refusal ratchet
// (internal/cli/refusal_resolution_ratchet_test.go), adapted to TypeScript.
//
// Every src/**/*.ts (and .tsx: the shipped tsconfig include covers both) is
// parsed with the TypeScript compiler API -- ts.createSourceFile, no
// type-checking, no emit -- and every REFUSAL-ORIGIN SITE is collected by
// CARRIER (how the sentence reaches a reader), never by one constructor name:
//
//  1. `new <XError>(<message>)` anywhere, thrown or returned, where
//     <message> is statically known: a string literal, a no-substitution
//     template, or a template whose substitutions normalize to `${…}`.
//     The message is the LAST argument: this project's typed refusals are
//     code-first, sentence-last (`super(`${code}: ${message}`)` in
//     LensExecutionRefusedError and ProbeTreeRefusedError), while `Error`
//     takes a single message. Constructions whose message is computed at
//     runtime are counted and logged, never analyzed.
//  2. A `return` of a statically known string from a method named `Error()`
//     (the value that method returns IS the sentence the operator reads).
//  3. Every member of an exported `*_REFUSALS` const array: a closed refusal
//     set is a refusal surface even when no throw site quotes it.
//
// Identity is `<repo-relative path, forward slashes> "<normalized message>"`,
// with the message JSON-quoted. Normalization collapses whitespace and turns
// every template substitution into `${…}`, so changing an expression does not
// churn the baseline while changing the wording does. Comparison is a
// multiset (repeats are meaningful), like the dead-code ratchet.
//
// Each site either:
//  (a) names a runnable continuation (`gentle-mcp <verb>`) in the message,
//  (b) carries an adjacent `// refusal:by-design <shape>: <reason>` marker,
//      shape from the closed vocabulary operator-knowledge | world-action |
//      human-authority, reason non-empty, or
//  (c) is frozen in .refusal-baseline.txt.
// A site matching none is a violation. The baseline may only shrink: an entry
// that matches no analyzed site fails as `unmatched` (fixed vs. lost coverage
// is indistinguishable from here), and an entry whose site now classifies as
// (a)/(b) fails as `tighten` -- both are deliberate, reviewable `--update`s.
//
//   npm run ratchet:refusals               check against .refusal-baseline.txt
//   npm run ratchet:refusals -- --update   rewrite the baseline (reviewable)
//
// Fail loud: a missing source tree, an unreadable file, a parser producing no
// source file or parse diagnostics, a marker that cannot be trusted, or a
// census that collects nothing is a failure, never an empty pass.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

// The closed by-design vocabulary (the bench classifier's taxonomy in
// gentle-ai): what kind of reason makes "no command can honestly exist here"
// true.
export const BY_DESIGN_SHAPES = new Set(['operator-knowledge', 'world-action', 'human-authority']);

// The substring that identifies a marker ATTEMPT. Any comment containing it
// must parse as a valid marker attached to an in-scope site; a malformed or
// orphaned attempt is an error, never silence.
export const MARKER_HINT = 'refusal:by-design';

const MARKER_GRAMMAR = /^refusal:by-design\s+([a-z-]+):\s*(\S.*)$/;

// An explicit runnable continuation. A lowercase letter directly after
// "gentle-mcp " excludes prose that mentions the product without a command.
const NAMED_CONTINUATION = /gentle-mcp\s+[a-z]/;

const SOURCE_EXTENSIONS = ['.ts', '.tsx'];

// Collapse every whitespace run (spaces, tabs, CRLF) to one space. The same
// text read from a CRLF checkout and an LF checkout normalizes identically.
export function normalizeMessage(text) {
  return text.replace(/\s+/g, ' ').trim();
}

// The cooked text of a template: literal spans kept verbatim, every
// substitution replaced by the fixed placeholder. The expression's text is
// deliberately not an input, so swapping `error.message` for `String(error)`
// does not churn the baseline; editing the wording does.
export function normalizeTemplateText(headText, spanTexts) {
  let text = headText;
  for (const span of spanTexts) text += '${…}' + span;
  return text;
}

// The statically known message of an expression, normalized, or null when the
// value is built at runtime. Concatenation and calls are not composed in:
// only literal, no-substitution template and template-with-placeholders.
export function staticMessage(expression) {
  if (expression === undefined || expression === null) return null;
  let node = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      node = node.expression;
      continue;
    }
    if (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(node)) {
      node = node.expression;
      continue;
    }
    break;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return normalizeMessage(node.text);
  if (ts.isTemplateExpression(node)) {
    return normalizeMessage(normalizeTemplateText(node.head.text, node.templateSpans.map((span) => span.literal.text)));
  }
  return null;
}

// Parse one comment's text as a by-design marker attempt.
//   null               no attempt in this comment
//   {kind:'malformed'} an attempt that does not match the grammar
//   {kind:'unknown-shape', shape}
//   {kind:'valid', shape, reason}
export function parseMarker(commentText) {
  const text = commentText
    .trim()
    .replace(/^\/\//, '')
    .replace(/^\/\*/, '')
    .replace(/\*\/$/, '')
    .trim();
  if (!text.includes(MARKER_HINT)) return null;
  const match = MARKER_GRAMMAR.exec(text);
  if (match === null) return { kind: 'malformed', text };
  const [, shape, reason] = match;
  if (!BY_DESIGN_SHAPES.has(shape)) return { kind: 'unknown-shape', shape, text };
  return { kind: 'valid', shape, reason: reason.trim(), text };
}

// Classify one analyzed site. `marker` is a parseMarker result or null.
export function classifyMessage(message, marker) {
  if (marker !== null && marker !== undefined) {
    if (marker.kind !== 'valid') return 'problem';
    return 'annotated';
  }
  return NAMED_CONTINUATION.test(message) ? 'named' : 'violation';
}

// The baseline key: repository-relative slash path plus the JSON-quoted
// normalized message. Line numbers are excluded, so an unrelated edit above a
// site never churns the baseline; editing the message re-opens the question.
export function refusalKey(fileLabel, message) {
  return `${fileLabel} ${JSON.stringify(message)}`;
}

// Baseline lines, in file order and WITH repeats (duplicate lines are
// meaningful: each is one frozen refusal). `#` header comments and blank
// lines are ignored.
export function parseBaselineEntries(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

// Count-aware drift between the current census and the frozen baseline.
//   newEntries  violations not covered by the baseline (may only be zero)
//   unmatched   baseline entries that match no analyzed site at all
//   tighten     baseline entries whose site now names a continuation or is
//               annotated -- the baseline can only shrink by --update
// For each key: new = max(0, violations - baseline);
// unmatched = max(0, baseline - analyzed); tighten = min(matched, compliant).
export function diffRefusalBaseline({ analyzed, violations, compliant, baseline }) {
  const counts = (entries) => {
    const byEntry = new Map();
    for (const entry of entries) byEntry.set(entry, (byEntry.get(entry) ?? 0) + 1);
    return byEntry;
  };
  const analyzedCounts = counts(analyzed);
  const violationCounts = counts(violations);
  const compliantCounts = counts(compliant);
  const baselineCounts = counts(baseline);
  const keys = [...new Set([...analyzedCounts.keys(), ...violationCounts.keys(), ...baselineCounts.keys()])].sort();
  const newEntries = [];
  const unmatched = [];
  const tighten = [];
  for (const key of keys) {
    const frozen = baselineCounts.get(key) ?? 0;
    const seen = analyzedCounts.get(key) ?? 0;
    const violated = violationCounts.get(key) ?? 0;
    const satisfied = compliantCounts.get(key) ?? 0;
    if (violated > frozen) newEntries.push({ entry: key, delta: violated - frozen });
    if (frozen > seen) unmatched.push({ entry: key, delta: frozen - seen });
    const matched = Math.min(frozen, seen);
    const resolved = Math.min(matched, satisfied);
    if (resolved > 0) tighten.push({ entry: key, delta: resolved });
  }
  return { newEntries, unmatched, tighten };
}

const HEADER = [
  '# Refusal-wording ratchet baseline (ADR 0050): frozen refusal-origin',
  '# messages over src/. Keyed by path + normalized message; template',
  '# substitutions normalize to ${…}. Update deliberately with:',
  '#   npm run ratchet:refusals -- --update',
];

// 1-based line of a character offset.
function lineAt(text, position) {
  let line = 1;
  for (let index = 0; index < position && index < text.length; index += 1) {
    if (text[index] === '\n') line += 1;
  }
  return line;
}

// Every by-design marker attempt in one file, keyed by the END line of its
// comment (a trailing marker sits on the site's line; an own-line marker sits
// on the line above).
function collectMarkers(text) {
  const markers = new Map();
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const raw = scanner.getTokenText();
      const marker = parseMarker(raw);
      if (marker !== null) {
        const line = lineAt(text, scanner.getTokenStart() + raw.length);
        markers.set(line, { ...marker, line, consumed: false });
      }
    }
    token = scanner.scan();
  }
  return markers;
}

// The marker adjacent to a site: on its line (trailing) or the line above.
function markerAt(markers, line) {
  return markers.get(line) ?? markers.get(line - 1);
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

// A callee whose name ends in Error, so `Error` and every typed refusal
// (`LensExecutionRefusedError`, `ArtifactAdmissionError`, ...) are carriers.
function errorCalleeName(expression) {
  if (ts.isIdentifier(expression)) return /Error$/.test(expression.text) ? expression.text : null;
  if (ts.isPropertyAccessExpression(expression)) {
    const name = expression.name.text;
    return /Error$/.test(name) ? name : null;
  }
  return null;
}

function unwrapExpression(expression) {
  let node = expression;
  while (node !== undefined) {
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(node))
    ) {
      node = node.expression;
      continue;
    }
    return node;
  }
  return undefined;
}

// Parse and analyze one source file. Returns { sites, unanalyzable, problems }
// or { failure } for a parser that produced nothing trustworthy.
export function analyzeSourceFile(fileLabel, text) {
  const kind = fileLabel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileLabel, text, ts.ScriptTarget.Latest, true, kind);
  if (sourceFile === undefined || sourceFile === null) return { failure: `parser produced no source file for ${fileLabel}` };
  const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
  if (parseDiagnostics.length > 0) {
    const detail = parseDiagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')).join('; ');
    return { failure: `unparseable shape in ${fileLabel}: ${detail}` };
  }

  const markers = collectMarkers(text);
  const sites = [];
  const unanalyzable = [];
  const problems = [];

  // A marker adjacent to a site is consumed; its own defects are reported
  // here, never silenced.
  const markerProblem = (marker, line, analyzable) => {
    marker.consumed = true;
    if (marker.kind === 'malformed') {
      problems.push(
        `${fileLabel}:${line} has a malformed refusal:by-design marker (${JSON.stringify(marker.text)}); the grammar is \`refusal:by-design <shape>: <reason>\``,
      );
      return;
    }
    if (marker.kind === 'unknown-shape') {
      problems.push(
        `${fileLabel}:${line} declares by-design shape "${marker.shape}", which is not in the closed vocabulary (operator-knowledge, world-action, human-authority); an unrecognized shape is a corpus error, never a pass`,
      );
      return;
    }
    if (!analyzable) {
      problems.push(
        `${fileLabel}:${line} carries a refusal:by-design marker on a message that is not statically known; the marker exempts nothing it cannot see`,
      );
    }
  };

  const record = (node, constructor, message, line) => {
    sites.push({ file: fileLabel, line, constructor, message, marker: markerAt(markers, line) });
  };

  walk(sourceFile, (node) => {
    // Carrier 1: an error construction with a statically known message.
    if (ts.isNewExpression(node)) {
      const constructor = errorCalleeName(node.expression);
      if (constructor === null) return;
      const args = node.arguments ?? [];
      if (args.length === 0) return;
      const messageArg = args.length === 1 ? args[0] : args[args.length - 1];
      const message = staticMessage(messageArg);
      const line = lineAt(text, node.getStart(sourceFile));
      if (message === null) {
        const marker = markerAt(markers, line);
        if (marker !== undefined) markerProblem(marker, line, false);
        unanalyzable.push({ file: fileLabel, line, constructor });
        return;
      }
      record(node, constructor, message, line);
      return;
    }

    // Carrier 2: a statically known string returned from an Error() method.
    if (ts.isMethodDeclaration(node) && node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === 'Error' && node.body !== undefined) {
      walk(node.body, (inner) => {
        if (!ts.isReturnStatement(inner) || inner.expression === undefined) return;
        // An error constructed inside Error() is already carrier 1's; counting
        // it twice would double-report it.
        if (ts.isNewExpression(inner.expression) && errorCalleeName(inner.expression.expression) !== null) return;
        const line = lineAt(text, inner.getStart(sourceFile));
        const message = staticMessage(inner.expression);
        if (message === null) {
          const marker = markerAt(markers, line);
          if (marker !== undefined) markerProblem(marker, line, false);
          unanalyzable.push({ file: fileLabel, line, constructor: 'Error() string' });
          return;
        }
        record(inner, 'Error() string', message, line);
      });
      return;
    }

    // Carrier 3: the members of an exported *_REFUSALS const array.
    if (ts.isVariableStatement(node) && (node.modifiers ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.name.text.endsWith('_REFUSALS')) continue;
        const initializer = unwrapExpression(declaration.initializer);
        if (initializer === undefined || !ts.isArrayLiteralExpression(initializer)) continue;
        for (const element of initializer.elements) {
          const line = lineAt(text, element.getStart(sourceFile));
          const message = staticMessage(element);
          if (message === null) {
            unanalyzable.push({ file: fileLabel, line, constructor: `${declaration.name.text}[]` });
            continue;
          }
          record(element, `${declaration.name.text}[]`, message, line);
        }
      }
    }
  });

  for (const site of sites) {
    if (site.marker !== undefined) markerProblem(site.marker, site.line, true);
  }

  for (const marker of markers.values()) {
    if (marker.consumed) continue;
    problems.push(
      `${fileLabel}:${marker.line} has a refusal:by-design marker adjacent to no refusal-origin site; a marker attached to nothing exempts nothing`,
    );
  }

  return { sites, unanalyzable, problems };
}

// Every source file under src/, as sorted forward-slash paths relative to the
// package root. Directories are walked recursively and deterministically.
function collectSourceFiles(packageRoot, srcRoot) {
  const files = [];
  const visitDirectory = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        visitDirectory(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) continue;
      files.push(relative(packageRoot, absolute).split(sep).join('/'));
    }
  };
  visitDirectory(srcRoot);
  return files.sort();
}

function main() {
  const args = process.argv.slice(2);
  const updateMode = args.includes('--update');
  const unknown = args.filter((arg) => arg !== '--update');
  if (unknown.length > 0) {
    console.error(`unknown argument(s): ${unknown.join(' ')} (expected only --update)`);
    process.exit(2);
  }

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const srcRoot = join(packageRoot, 'src');
  const baselinePath = join(packageRoot, '.refusal-baseline.txt');

  function fail(message) {
    console.error(`refusal ratchet failed: ${message}`);
    process.exit(1);
  }

  if (!existsSync(srcRoot)) fail(`source tree missing at src (${srcRoot})`);
  const files = collectSourceFiles(packageRoot, srcRoot);
  if (files.length === 0) fail(`no TypeScript sources found under ${srcRoot}; an empty walk is never a pass`);

  const sites = [];
  const unanalyzable = [];
  const problems = [];
  for (const fileLabel of files) {
    let text;
    try {
      text = readFileSync(join(packageRoot, ...fileLabel.split('/')), 'utf8');
    } catch (error) {
      fail(`cannot read ${fileLabel}: ${error.message}`);
    }
    const analysis = analyzeSourceFile(fileLabel, text);
    if (analysis.failure !== undefined) fail(analysis.failure);
    sites.push(...analysis.sites);
    unanalyzable.push(...analysis.unanalyzable);
    problems.push(...analysis.problems);
  }
  if (sites.length === 0) fail('the walk collected no refusal-origin sites; a census that sees nothing is broken, not clean');

  const classified = sites.map((site) => ({ ...site, kind: classifyMessage(site.message, site.marker) }));
  const analyzed = classified.map((site) => refusalKey(site.file, site.message));
  const violations = classified.filter((site) => site.kind === 'violation').map((site) => refusalKey(site.file, site.message));
  const compliant = classified.filter((site) => site.kind === 'named' || site.kind === 'annotated').map((site) => refusalKey(site.file, site.message));
  const named = classified.filter((site) => site.kind === 'named').length;
  const annotated = classified.filter((site) => site.kind === 'annotated').length;

  console.log(
    `refusal ratchet: sites ${sites.length} = violations ${violations.length} + named ${named} + annotated ${annotated}; unanalyzable ${unanalyzable.length}; problems ${problems.length}`,
  );
  for (const site of unanalyzable) console.log(`  unanalyzable (runtime-built message, out of scope by construction): ${site.file}:${site.line} ${site.constructor}`);

  if (problems.length > 0) {
    for (const problem of problems.sort()) console.error(`  problem: ${problem}`);
    fail('a marker that cannot be trusted poisons the exemption it grants; fix the marker first');
  }

  if (updateMode) {
    writeFileSync(baselinePath, `${[...HEADER, ...violations.sort()].join('\n')}\n`, 'utf8');
    console.log(`refusal ratchet baseline updated: ${violations.length} entr${violations.length === 1 ? 'y' : 'ies'} frozen in .refusal-baseline.txt`);
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    fail('baseline .refusal-baseline.txt is missing; create it deliberately with: npm run ratchet:refusals -- --update');
  }
  const baseline = parseBaselineEntries(readFileSync(baselinePath, 'utf8'));
  const { newEntries, unmatched, tighten } = diffRefusalBaseline({ analyzed, violations, compliant, baseline });
  const sum = (entries) => entries.reduce((total, { delta }) => total + delta, 0);

  console.log(
    `refusal ratchet: sites ${sites.length}, violations ${violations.length}, baseline ${baseline.length}, new ${sum(newEntries)}, unmatched ${sum(unmatched)}, tighten ${sum(tighten)}`,
  );
  if (newEntries.length > 0 || unmatched.length > 0 || tighten.length > 0) {
    for (const { entry, delta } of newEntries) console.error(`  new (+${delta}): ${entry}`);
    for (const { entry, delta } of unmatched) console.error(`  unmatched (+${delta}): ${entry}`);
    for (const { entry, delta } of tighten) console.error(`  tighten (-${delta}): ${entry}`);
    if (newEntries.length > 0) {
      console.error(
        'new refusal wording with no named resolution: name the runnable continuation in the message (`gentle-mcp ...`), annotate it (`// refusal:by-design <shape>: <why>`), or freeze it deliberately with: npm run ratchet:refusals -- --update',
      );
    }
    if (unmatched.length > 0) {
      console.error(
        'baseline entries match no analyzed refusal site; if the refusal was fixed or removed, shrink the baseline with: npm run ratchet:refusals -- --update -- but if it moved into a shape this analyzer cannot see, put it back in an analyzable shape instead of deleting the entry',
      );
    }
    if (tighten.length > 0) {
      console.error('baseline entries now name a resolution or are annotated; shrink the baseline deliberately with: npm run ratchet:refusals -- --update');
    }
    process.exit(1);
  }
  console.log('refusal ratchet OK: refusal wording matches the frozen baseline');
}

// Main-guard: importing this module (tests) must not execute the ratchet.
const isMainModule = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  main();
}
