// Dead-code ratchet (ADR 0047): fail the suite on NEW dead code against a
// frozen baseline. Spawns the TypeScript compiler over src/ (the tsconfig
// `include`) with --noUnusedLocals --noUnusedParameters layered via CLI
// flags only — the shipped tsconfig keeps those flags OFF, because enabling
// them globally would break the build on the baseline entries below with no
// migration path. Each unused diagnostic normalizes to
//   <repo-relative path, forward slashes> TS<code> <symbol>
// with line/column deliberately EXCLUDED: identity is the symbol, so an
// unrelated edit shifting lines does not churn the baseline. A symbol
// rename surfaces as one resolved + one new entry (intended friction),
// requiring an explicit update.
//
//   npm run ratchet:deadcode               check against .deadcode-baseline.txt
//   npm run ratchet:deadcode -- --update   rewrite the baseline (reviewable)
// Check mode is a strict symmetric diff: new entries fail, and resolved
// entries fail too — a shrinking baseline is updated deliberately via
// --update, never silently. The diff is count-aware (multiset): two
// distinct symbols can share one normalized key (two unused locals with
// the same name, or two unquoted 6192 fallbacks), so duplicate keys are
// compared by multiplicity and duplicate baseline lines are meaningful.
// A dead compiler is never a pass: a missing tsc, a spawn failure,
// unparseable output, or any non-unused diagnostic (a real compile
// error) fails loud naming the cause.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every tsc diagnostic code whose meaning is "declared but unused".
// 6133 value never read, 6138 property never read, 6192 all imports in a
// declaration unused, 6196 declared but never used, 6198 all destructured
// elements unused, 6199 all variables unused, 6205 all type parameters
// unused. Anything else is a real compile error and fails loud.
const UNUSED_CODES = new Set(['6133', '6138', '6192', '6196', '6198', '6199', '6205']);

const DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): error TS(\d+): (.*)$/;

// Symbol: the first single-quoted name in the message (6133/6138/6196
// quote it). Fallback for unquoted messages (6192/6198/6199/6205, which
// name no symbol): the whole message, whitespace collapsed — identity
// stays path + code + message, stable under unrelated edits.
export function normalizeDiagnostic({ file, code, message }, packageRoot) {
  const quoted = /'([^']+)'/.exec(message);
  const symbol = quoted !== null ? quoted[1] : message.trim().replace(/\s+/g, ' ');
  const relPath = relative(packageRoot, resolve(packageRoot, file)).split(sep).join('/');
  return `${relPath} TS${code} ${symbol}`;
}

// Baseline lines, in file order and WITH repeats (duplicate lines are
// meaningful: each is one baselined diagnostic). `#` header comments and
// blank lines are ignored.
export function parseBaselineEntries(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

// Count-aware (multiset) diff: identity stays <path> <code> <symbol> with
// line/column excluded, but comparison is by multiplicity. For each key,
// new = currentCount - baselineCount when positive, resolved =
// baselineCount - currentCount when positive; any non-zero delta in
// either direction is reported with its magnitude.
export function diffMultisets(currentEntries, baselineEntries) {
  const countByEntry = (entries) => {
    const counts = new Map();
    for (const entry of entries) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    return counts;
  };
  const currentCounts = countByEntry(currentEntries);
  const baselineCounts = countByEntry(baselineEntries);
  const added = [];
  const resolved = [];
  for (const entry of [...new Set([...currentCounts.keys(), ...baselineCounts.keys()])].sort()) {
    const delta = (currentCounts.get(entry) ?? 0) - (baselineCounts.get(entry) ?? 0);
    if (delta > 0) added.push({ entry, delta });
    else if (delta < 0) resolved.push({ entry, delta: -delta });
  }
  return { added, resolved };
}

const HEADER = [
  '# Dead-code ratchet baseline (ADR 0047): frozen tsc --noUnusedLocals',
  '# --noUnusedParameters diagnostics over src/. Line/column excluded by',
  '# design; identity is path + code + symbol. Update deliberately with:',
  '#   npm run ratchet:deadcode -- --update',
];

function main() {
  const args = process.argv.slice(2);
  const updateMode = args.includes('--update');
  const unknown = args.filter((arg) => arg !== '--update');
  if (unknown.length > 0) {
    console.error(`unknown argument(s): ${unknown.join(' ')} (expected only --update)`);
    process.exit(2);
  }

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const baselinePath = join(packageRoot, '.deadcode-baseline.txt');
  const tscPath = join(packageRoot, 'node_modules/typescript/bin/tsc');

  function fail(message) {
    console.error(`deadcode ratchet failed: ${message}`);
    process.exit(1);
  }

  if (!existsSync(tscPath)) {
    fail(`TypeScript compiler missing at node_modules/typescript/bin/tsc (${tscPath}); run npm install first`);
  }

  const res = spawnSync(
    process.execPath,
    [tscPath, '-p', 'tsconfig.json', '--noEmit', '--noUnusedLocals', '--noUnusedParameters', '--pretty', 'false'],
    { cwd: packageRoot, encoding: 'utf8', shell: false },
  );
  if (res.error) {
    fail(`could not spawn tsc (${res.error.message})`);
  }
  if (res.signal) {
    fail(`tsc terminated by signal ${res.signal}`);
  }
  const stderr = (res.stderr ?? '').trim();
  if (stderr.length > 0) {
    fail(`tsc wrote to stderr instead of diagnostics:\n${stderr}`);
  }
  // tsc exits 0 with no diagnostics and 2 when diagnostics were reported;
  // any other status is a compiler failure, never a pass.
  if (res.status !== 0 && res.status !== 2) {
    fail(`tsc exited ${res.status} without parseable diagnostics:\n${(res.stdout ?? '').trim()}`);
  }

  const current = [];
  const realErrors = [];
  const unparsed = [];
  for (const line of (res.stdout ?? '').split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const match = DIAGNOSTIC.exec(line);
    if (match === null) {
      unparsed.push(line);
      continue;
    }
    const [, file, , , code, message] = match;
    if (!UNUSED_CODES.has(code)) {
      realErrors.push(line);
      continue;
    }
    current.push(normalizeDiagnostic({ file, code, message }, packageRoot));
  }
  if (unparsed.length > 0) {
    fail(`tsc emitted unparseable output:\n${unparsed.map((line) => `  ${line}`).join('\n')}`);
  }
  if (realErrors.length > 0) {
    fail(`tsc reported ${realErrors.length} non-unused error(s); fix the build before the ratchet can measure:\n${realErrors.map((line) => `  ${line}`).join('\n')}`);
  }

  const sortedCurrent = [...current].sort();

  if (updateMode) {
    writeFileSync(baselinePath, `${[...HEADER, ...sortedCurrent].join('\n')}\n`, 'utf8');
    console.log(`deadcode ratchet baseline updated: ${sortedCurrent.length} entr${sortedCurrent.length === 1 ? 'y' : 'ies'} frozen in .deadcode-baseline.txt`);
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    fail('baseline .deadcode-baseline.txt is missing; create it deliberately with: npm run ratchet:deadcode -- --update');
  }
  const baseline = parseBaselineEntries(readFileSync(baselinePath, 'utf8'));
  const { added, resolved } = diffMultisets(current, baseline);
  const addedTotal = added.reduce((sum, { delta }) => sum + delta, 0);
  const resolvedTotal = resolved.reduce((sum, { delta }) => sum + delta, 0);

  console.log(`deadcode ratchet: current ${current.length}, baseline ${baseline.length}, new ${addedTotal}, resolved ${resolvedTotal}`);
  if (added.length > 0 || resolved.length > 0) {
    for (const { entry, delta } of added) console.error(`  new (+${delta}): ${entry}`);
    for (const { entry, delta } of resolved) console.error(`  resolved (-${delta}): ${entry}`);
    if (added.length > 0) console.error('new dead code is not allowed; remove it, or freeze it deliberately with: npm run ratchet:deadcode -- --update');
    if (resolved.length > 0) console.error('baseline entries resolved; shrink the baseline deliberately with: npm run ratchet:deadcode -- --update');
    process.exit(1);
  }
  console.log('deadcode ratchet OK: no new dead code against the frozen baseline');
}

// Main-guard: importing this module (tests) must not execute the ratchet.
const isMainModule = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  main();
}
