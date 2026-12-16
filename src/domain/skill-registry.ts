/**
 * Pure skill catalog rules (SEP-2640 / Agent Skills shape): frontmatter
 * parsing, entry validation, and catalog assembly. Hashes and sizes arrive
 * as inputs from the adapter; this module never touches disk, clock or
 * network. No reserved-substring rule on names: SEP-2640 validation has
 * none, so this catalog does not invent one (host registries own that).
 */
import { createHash } from 'node:crypto';

export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 1024;
export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;

const NAME_PATTERN = /^[\da-z]+(?:-[\da-z]+)*$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  extra: Record<string, string>;
}

export interface SkillFileInput {
  relPath: string;
  sha256hex: string;
  size: number;
}

export interface SkillCatalogInput {
  dirName: string;
  files: SkillFileInput[];
  skillMdText: string;
}

export interface SkillResourceEntry {
  uri: string;
  digest: string;
  size: number;
}

export interface SkillEntry {
  name: string;
  description: string;
  uri: string;
  resources: SkillResourceEntry[];
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Minimal frontmatter parser: only the leading `---` block, `key: value`
 * lines, surrounding quotes stripped. Other keys land in `extra`; lines
 * without a colon and blank lines are ignored.
 */
export function parseFrontmatter(text: string): SkillFrontmatter {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = withoutBom.split(/\r\n|\n|\r/);
  if (lines[0] === undefined || lines[0].trim() !== '---') {
    throw new Error('invalid skill frontmatter: SKILL.md must begin with a "---" line');
  }
  let closing = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      closing = i;
      break;
    }
  }
  if (closing === -1) {
    throw new Error('invalid skill frontmatter: unterminated frontmatter (missing closing "---" line)');
  }
  const result: SkillFrontmatter = { extra: {} };
  for (let i = 1; i < closing; i++) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    if (key.length === 0) continue;
    const value = stripQuotes(line.slice(colon + 1).trim());
    if (key === 'name') result.name = value;
    else if (key === 'description') result.description = value;
    else result.extra[key] = value;
  }
  return result;
}

export function validateSkillEntry(
  dirName: string,
  frontmatter: { name?: string; description?: string },
): void {
  const { name, description } = frontmatter;
  if (name === undefined || name.length === 0) {
    throw new Error('invalid skill name: name is required in frontmatter');
  }
  if (name.length > MAX_SKILL_NAME_CHARS) {
    throw new Error(
      `invalid skill name "${name}": must be at most ${MAX_SKILL_NAME_CHARS} characters`,
    );
  }
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `invalid skill name "${name}": must be lowercase letters, digits and single hyphens`,
    );
  }
  if (name !== dirName) {
    throw new Error(`invalid skill name "${name}": must match directory name "${dirName}"`);
  }
  if (description === undefined || description.trim().length === 0) {
    throw new Error('invalid skill description: description is required and must be non-empty');
  }
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    throw new Error(
      `invalid skill description: must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters`,
    );
  }
}

/** Assemble validated, name-sorted catalog entries from adapter-supplied inputs. */
export function buildCatalog(inputs: readonly SkillCatalogInput[]): SkillEntry[] {
  const seen = new Set<string>();
  const entries: SkillEntry[] = [];
  for (const input of inputs) {
    let frontmatter: SkillFrontmatter;
    try {
      frontmatter = parseFrontmatter(input.skillMdText);
    } catch (error) {
      throw new Error(
        `invalid skill "${input.dirName}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    validateSkillEntry(input.dirName, frontmatter);
    const name = frontmatter.name as string;
    if (seen.has(name)) {
      throw new Error(`duplicate skill name "${name}"`);
    }
    seen.add(name);
    if (input.files.length > MAX_SKILL_FILES) {
      throw new Error(`skill "${name}" exceeds the ${MAX_SKILL_FILES}-file limit`);
    }
    const totalBytes = input.files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_SKILL_BYTES) {
      throw new Error(`skill "${name}" exceeds the 16 MiB size limit`);
    }
    const relPaths = new Set<string>();
    for (const file of input.files) {
      if (relPaths.has(file.relPath)) {
        throw new Error(`skill "${name}" lists file "${file.relPath}" more than once`);
      }
      relPaths.add(file.relPath);
      if (!SHA256_HEX_PATTERN.test(file.sha256hex)) {
        throw new Error(
          `skill "${name}" file "${file.relPath}" has an invalid sha256 digest (expected 64 hex characters)`,
        );
      }
    }
    if (!relPaths.has('SKILL.md')) {
      throw new Error(`skill "${name}" is missing SKILL.md`);
    }
    const resources: SkillResourceEntry[] = [...input.files]
      .sort((a, b) => compareStrings(a.relPath, b.relPath))
      .map((file) => ({
        uri: `skill://${name}/${file.relPath}`,
        digest: `sha256:${file.sha256hex.toLowerCase()}`,
        size: file.size,
      }));
    entries.push({
      name,
      description: frontmatter.description as string,
      uri: `skill://${name}/SKILL.md`,
      resources,
    });
  }
  entries.sort((a, b) => compareStrings(a.name, b.name));
  return entries;
}

/* ------------------------------------------------------------------ *
 * Skill registry index rendering (feature 0062, ADR 0044).
 *
 * A pure, deterministic render of a catalog into the project's
 * `.atl/skill-registry.md` index: same catalog in, same bytes out —
 * no disk, no clock. Catalog entries carry no origin or filesystem
 * path (only the `skill://` URI), so the input view accepts an
 * optional origin/location enrichment from the generation service;
 * absent origin renders as `bundled` (the package catalog is the
 * default source) and absent location falls back to the entry URI,
 * exactly as the catalog reports it.
 * ------------------------------------------------------------------ */

export type SkillOrigin = 'bundled' | 'project';

export interface SkillRegistryEntryInput {
  name: string;
  description: string;
  uri?: string;
  origin?: SkillOrigin;
  path?: string;
}

/** Ownership marker carried by every generated registry index. */
export const SKILL_REGISTRY_MARKER = 'generated by gentle-mcp';

/** Emitted header prefix: marker + `skill-registry` token + fingerprint label. */
const SKILL_REGISTRY_HEADER_PREFIX = `<!-- ${SKILL_REGISTRY_MARKER} · skill-registry · fingerprint:sha256:`;

/**
 * True only when the first non-empty line is the generated header
 * (our ownership proof). Leading blank lines are allowed so an
 * editor-added blank line, a BOM, or CRLF endings do not orphan a
 * generated file; a prose mention of the marker anywhere else never
 * qualifies. A generated file with a hand-edited body (header intact)
 * still returns true by design (ADR 0044): this anchors ownership to
 * the header, it does not enforce fingerprint freshness.
 */
export function hasSkillRegistryMarker(content: string): boolean {
  const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const line of withoutBom.split(/\r\n|\n|\r/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    return trimmed.startsWith(SKILL_REGISTRY_HEADER_PREFIX);
  }
  return false;
}

function registryStrings(catalog: readonly SkillRegistryEntryInput[]): string[] {
  return [...catalog]
    .sort((a, b) => compareStrings(a.name, b.name))
    .map((entry) => {
      const origin: SkillOrigin = entry.origin ?? 'bundled';
      const location = entry.path ?? entry.uri ?? `skill://${entry.name}/SKILL.md`;
      return [entry.name, entry.description, origin, location].join('\t');
    });
}

/**
 * Content-only fingerprint over the rendered entry lines (name-sorted),
 * so staleness is detectable from the header alone: any entry change
 * moves the fingerprint, an identical catalog never does.
 */
export function skillRegistryFingerprint(catalog: readonly SkillRegistryEntryInput[]): string {
  return createHash('sha256').update(registryStrings(catalog).join('\n'), 'utf8').digest('hex');
}

function markdownCell(value: string): string {
  const cleaned = value.replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|').trim();
  return cleaned.length === 0 ? '—' : cleaned;
}

/** Render the deterministic `.atl/skill-registry.md` index for a catalog. */
export function renderSkillRegistryIndex(catalog: readonly SkillRegistryEntryInput[]): string {
  const sorted = [...catalog].sort((a, b) => compareStrings(a.name, b.name));
  const lines: string[] = [
    `${SKILL_REGISTRY_HEADER_PREFIX}${skillRegistryFingerprint(catalog)} -->`,
    '',
    '# Skill Registry',
    '',
    'Generated by gentle-mcp from the live skill catalog — the same source `skills_list` serves: canonical package skills plus this project\'s `.agents/skills`. Refresh with `gentle-mcp skills registry` or by re-running setup. Do not edit by hand: a file without the generated marker is treated as user-owned and is never overwritten.',
    '',
    '## Skills',
    '',
    '| Skill | Trigger / description | Origin | Path |',
    '| --- | --- | --- | --- |',
    ...sorted.map((entry) => {
      const origin: SkillOrigin = entry.origin ?? 'bundled';
      const location = entry.path ?? entry.uri ?? `skill://${entry.name}/SKILL.md`;
      return `| \`${markdownCell(entry.name)}\` | ${markdownCell(entry.description)} | ${origin} | \`${markdownCell(location)}\` |`;
    }),
  ];
  return `${lines.join('\n')}\n`;
}
