// Publishes the review-integration JSON contracts (ADR 0037) from the single
// source of truth in code: the zod schemas registered in
// src/server/create-server.ts (TOOL_CONTRACT_SCHEMAS, imported here from the
// built dist/ output). Hand-written JSON beside the zod schemas would drift;
// these files are generated, committed, and byte-drift-tested instead.
//
// Entry points are the npm scripts, which build dist/ first:
//   npm run contracts:generate   rebuild, then write contracts/
//   npm run contracts:check      rebuild, then verify committed contracts/
// Do not invoke this script with bare node: a stale dist/ would silently
// generate/check against outdated schemas. Requires a prior build.
//
// Deterministic bytes: recursive key-sorted JSON, 2-space indent, LF line
// endings, trailing newline. A schema zod cannot represent fails the whole
// run loudly (named, nothing written) rather than being dropped silently.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as z from 'zod/v4';

import { REVIEW_INTEGRATION_CONTRACT_VERSION, TOOL_CONTRACT_SCHEMAS } from '../dist/server/create-server.js';

const args = process.argv.slice(2);
const checkMode = args.includes('--check');
const unknown = args.filter((arg) => arg !== '--check');
if (unknown.length > 0) {
  console.error(`unknown argument(s): ${unknown.join(' ')} (expected only --check)`);
  process.exit(2);
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Refuse loudly rather than publishing/checking nothing: a missing dist/
// import already throws, and an empty or absent registry export must not
// pass as a clean run. The npm scripts build dist/ first.
if (!Array.isArray(TOOL_CONTRACT_SCHEMAS) || TOOL_CONTRACT_SCHEMAS.length === 0) {
  console.error('contract generation failed: TOOL_CONTRACT_SCHEMAS is missing or empty in dist/server/create-server.js; run npm run build first (npm run contracts:generate / contracts:check do this)');
  process.exit(1);
}
if (typeof REVIEW_INTEGRATION_CONTRACT_VERSION !== 'string' || !/^\d+\./.test(REVIEW_INTEGRATION_CONTRACT_VERSION)) {
  console.error(`contract generation failed: REVIEW_INTEGRATION_CONTRACT_VERSION is missing or not a <major>.<minor>.<patch> string (got ${String(REVIEW_INTEGRATION_CONTRACT_VERSION)}); run npm run build first (npm run contracts:generate / contracts:check do this)`);
  process.exit(1);
}

// The version directory is derived from the version const (v<major>), so
// bumping the major can never rewrite the previous version directory
// (ADR 0037 retention rule). The manifest version equals the const by
// construction.
const versionDir = `v${REVIEW_INTEGRATION_CONTRACT_VERSION.split('.')[0]}`;
const contractsDir = join(packageRoot, 'contracts', 'review-integration', versionDir);
const schemasDir = join(contractsDir, 'schemas');

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortKeys(value[key]);
    return sorted;
  }
  return value;
}

function serialize(value) {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Build every artifact in memory first: a conversion failure aborts before
// anything is written, and names the exact tool schema that failed.
const failures = [];
const files = new Map(); // repo-relative path -> canonical text
const tools = [];
for (const tool of TOOL_CONTRACT_SCHEMAS) {
  const entry = { name: tool.name, input: `schemas/${tool.name}.input.json`, output: null, inputSha256: null, outputSha256: null };
  // Every tool must declare both schemas (ADR 0037). A null/undefined
  // output (or input) is a loud failure naming the tool, never a silent
  // skip that publishes a manifest entry with no output file.
  if (tool.output === null || tool.output === undefined) {
    failures.push(`${tool.name}.output: missing output schema (output must be non-null)`);
    tools.push(entry);
    continue;
  }
  for (const kind of ['input', 'output']) {
    const schema = tool[kind];
    if (schema === null || schema === undefined) {
      failures.push(`${tool.name}.${kind}: missing ${kind} schema (${kind} must be non-null)`);
      continue;
    }
    let json;
    try {
      json = z.toJSONSchema(schema, { unrepresentable: 'throw', reused: 'inline' });
    } catch (error) {
      failures.push(`${tool.name}.${kind}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const text = serialize(json);
    files.set(`schemas/${tool.name}.${kind}.json`, text);
    entry[`${kind}Sha256`] = sha256(text);
    if (kind === 'output') entry.output = `schemas/${tool.name}.output.json`;
  }
  tools.push(entry);
}
if (failures.length > 0) {
  console.error(`contract generation failed; ${failures.length} schema(s) cannot be represented as JSON Schema:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

const manifest = {
  contract: 'gentle-mcp.review-integration',
  version: REVIEW_INTEGRATION_CONTRACT_VERSION,
  generatedBy: 'scripts/generate-contracts.mjs',
  transports: ['command', 'relay'],
  tools,
};
files.set('manifest.json', serialize(manifest));

function toRepoPath(absolute) {
  return relative(contractsDir, absolute).split(sep).join('/');
}

function listCommittedFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listCommittedFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith('.json')) found.push(absolute);
  }
  return found;
}

if (checkMode) {
  const problems = [];
  const committed = new Map(listCommittedFiles(contractsDir).map((absolute) => [toRepoPath(absolute), absolute]));
  for (const [rel, expectedText] of files) {
    const absolute = committed.get(rel);
    if (absolute === undefined) {
      problems.push(`missing: contracts/review-integration/${versionDir}/${rel}`);
      continue;
    }
    // Strict byte-for-byte comparison, no CRLF normalization: the
    // .gitattributes pin (contracts/** text eol=lf) guarantees LF bytes
    // in repo and checkout, so a CRLF difference is real drift against
    // the manifest sha256 (computed over the exact LF bytes), not a
    // checkout artifact to hide.
    const committedText = readFileSync(absolute, 'utf8');
    if (committedText !== expectedText) problems.push(`mismatch: contracts/review-integration/${versionDir}/${rel}`);
  }
  for (const rel of committed.keys()) {
    if (!files.has(rel)) problems.push(`extra: contracts/review-integration/${versionDir}/${rel}`);
  }
  if (problems.length > 0) {
    console.error('published contracts are out of sync with the zod schemas; run npm run contracts:generate');
    for (const problem of problems.sort()) console.error(`  ${problem}`);
    process.exit(1);
  }
  console.log(`contracts OK: ${files.size} file(s) match the zod schemas (${tools.length} tools, version ${manifest.version})`);
} else {
  const committed = new Map(listCommittedFiles(contractsDir).map((absolute) => [toRepoPath(absolute), absolute]));
  for (const [rel, text] of files) {
    const absolute = join(contractsDir, rel);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, text, 'utf8');
  }
  for (const [rel, absolute] of committed) {
    if (!files.has(rel)) {
      rmSync(absolute);
      console.log(`removed stale: contracts/review-integration/${versionDir}/${rel}`);
    }
  }
  console.log(`wrote ${files.size} contract file(s) for ${tools.length} tools (version ${manifest.version})`);
}
