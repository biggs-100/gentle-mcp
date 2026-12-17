import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { componentId, type ComponentEntry, type ComponentId, type Preset } from '../domain/component-catalog.js';
import { parseFrontmatter, validateSkillEntry } from '../domain/skill-registry.js';

/**
 * The shipped component catalog as data (feature 0077, step 2 of the installer
 * ecosystem). The model is `src/domain/component-catalog.ts`; this adapter is
 * the IO edge that turns the shipped skills and personas trees into entries
 * satisfying it, mirroring `skill-catalog.ts`: every read stays
 * realpath-confined under the repository root, and defects are refused loudly
 * instead of skipped.
 *
 * Nothing installs anything here yet - the catalog is data a later delivery
 * step consumes.
 */

/**
 * The closed set of catalog-loading refusals. Like `COMPONENT_SELECTION_REFUSALS`,
 * every one is decided while loading, before anything is installed.
 */
export const COMPONENT_CATALOG_REFUSALS = [
  // refusal:by-design human-authority: only a human authors the shipped skills tree; the loader cannot invent a missing SKILL.md
  'missing_skill_md',
  // refusal:by-design human-authority: an asset that vanished from the tree is restored or removed by a human, not by a command
  'missing_asset',
  // refusal:by-design world-action: a real path outside the root is a filesystem fact; following it would let the tree name files it does not own
  'asset_escapes_root',
] as const;

export type ComponentCatalogRefusal = (typeof COMPONENT_CATALOG_REFUSALS)[number];

/**
 * A typed catalog refusal. The message keeps the code as its prefix
 * (`missing_skill_md: ...`) and `componentId` names the exact entry a caller
 * can act on.
 */
export class ComponentCatalogError extends Error {
  readonly code: ComponentCatalogRefusal;
  readonly componentId: ComponentId;

  constructor(code: ComponentCatalogRefusal, componentId: ComponentId, detail: string) {
    super(code + ': ' + detail);
    this.name = 'ComponentCatalogError';
    this.code = code;
    this.componentId = componentId;
  }
}

export interface LoadComponentCatalogOptions {
  /** The shipped skills tree, normally `<rootDir>/skills`. An absent tree loads as an empty catalog. */
  skillsRoot: string;
  /**
   * The shipped personas tree, normally `<rootDir>/personas`. Optional: when
   * omitted no persona entries load, so callers that predate the kind keep
   * working unchanged.
   */
  personasRoot?: string;
  /** The shipped subagents tree, normally `<rootDir>/subagents`. Optional like `personasRoot`. */
  subagentsRoot?: string;
  /** The shipped commands tree, normally `<rootDir>/commands`. Optional like `personasRoot`. */
  commandsRoot?: string;
  /** Repository root that `assets` paths are relative to. */
  rootDir: string;
}

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Refuse a path that is not confined to the repository root. */
function confined(candidate: string, rootReal: string, id: ComponentId, subject: string): void {
  if (isInside(candidate, rootReal)) return;
  // refusal:by-design world-action: a path outside the root is a filesystem fact; no command makes following it safe
  throw new ComponentCatalogError(
    'asset_escapes_root',
    id,
    `"${subject}" resolves outside the repository root ${rootReal}`,
  );
}

/** Refuse a catalog asset that does not exist under the repository root. */
function requireAsset(asset: string, rootReal: string, id: ComponentId): void {
  if (existsSync(join(rootReal, asset))) return;
  // refusal:by-design human-authority: the catalog names an asset the tree no longer has; only a human restores or removes it
  throw new ComponentCatalogError('missing_asset', id, `catalog asset "${asset}" does not exist under the repository root`);
}

/** Longest description kept from a Markdown component's first non-empty line, in characters. */
const MARKDOWN_DESCRIPTION_LIMIT = 160;

/**
 * A persona, subagent or command file is plain Markdown: no frontmatter is
 * required or parsed, so its description is the first non-empty line, trimmed
 * and truncated to `MARKDOWN_DESCRIPTION_LIMIT` characters with a trailing
 * ellipsis. An empty file yields an empty description rather than a refusal.
 */
function markdownDescription(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length > 0) ?? '';
  return line.length <= MARKDOWN_DESCRIPTION_LIMIT
    ? line
    : line.slice(0, MARKDOWN_DESCRIPTION_LIMIT - 3) + '...';
}

/** One Markdown-file component tree: the kind it yields and where it lives. */
interface MarkdownComponentTree {
  readonly kind: 'persona' | 'subagent' | 'command';
  /** Absolute tree root, normally `<rootDir>/<kind>s`. */
  readonly root: string;
}

/**
 * Load one Markdown-file component tree into `entries`: one entry per
 * `*.md` file, named by the file stem, with the repo-relative file as its
 * asset. Reads stay realpath-confined under the repository root, and the same
 * drift rules as skills apply - enumerating the tree and then requiring each
 * asset means an extra file shows up in the catalog and a catalogued file that
 * vanished refuses as `missing_asset`.
 */
function loadMarkdownTree(tree: MarkdownComponentTree, rootReal: string, entries: ComponentEntry[]): void {
  const treeRoot = resolve(tree.root);
  if (!existsSync(treeRoot)) return;
  const treeReal = realpathSync(treeRoot);
  const dirents = readdirSync(treeReal, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name));
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.') || !dirent.name.endsWith('.md')) continue;
    const name = dirent.name.slice(0, -'.md'.length);
    if (name.length === 0) continue;
    const id = componentId(tree.kind, name);
    const filePath = join(treeReal, dirent.name);
    confined(filePath, rootReal, id, tree.kind + ' file "' + dirent.name + '"');
    if (!existsSync(filePath)) {
      requireAsset(relative(rootReal, filePath).split(sep).join('/'), rootReal, id);
      continue;
    }
    if (!statSync(filePath).isFile()) continue;
    const fileReal = realpathSync(filePath);
    confined(fileReal, rootReal, id, tree.kind + ' file "' + dirent.name + '"');

    const asset = relative(rootReal, filePath).split(sep).join('/');
    requireAsset(asset, rootReal, id);
    entries.push({
      id,
      kind: tree.kind,
      name,
      description: markdownDescription(readFileSync(fileReal, 'utf8')),
      assets: [asset],
    });
  }
}

/**
 * Load the shipped component catalog from the skills and personas trees.
 *
 * Skills: one `skill` entry per directory holding a SKILL.md, named and
 * described by its frontmatter exactly as the skill catalog parses it, with
 * the skill directory as its asset.
 *
 * Personas, subagents and commands (each only when its root is given): one
 * entry per `*.md` file under that tree, named by the file stem and described
 * by its first non-empty line, with the file as its asset. Enumerating the
 * tree and then requiring each asset means an extra file shows up in the
 * catalog and a catalogued file that vanished refuses as `missing_asset`, so
 * the tree and the catalog cannot drift apart silently.
 *
 * Entries are sorted by id, so the same trees always yield the same catalog.
 * Refuses (typed, closed set) a skill directory without SKILL.md, an asset
 * that is missing, or a path escaping the repository root.
 */
export function loadComponentCatalog(options: LoadComponentCatalogOptions): ComponentEntry[] {
  const rootReal = realpathSync(resolve(options.rootDir));
  const entries: ComponentEntry[] = [];

  const skillsRoot = resolve(options.skillsRoot);
  if (existsSync(skillsRoot)) {
    const skillsReal = realpathSync(skillsRoot);

    const dirents = readdirSync(skillsReal, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name));
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.')) continue;
      const id = componentId('skill', dirent.name);
      const skillDir = join(skillsReal, dirent.name);
      confined(skillDir, rootReal, id, `skill directory "${dirent.name}"`);
      if (!existsSync(skillDir)) {
        requireAsset(relative(rootReal, skillDir).split(sep).join('/'), rootReal, id);
        continue;
      }
      if (!statSync(skillDir).isDirectory()) continue;
      const skillReal = realpathSync(skillDir);
      confined(skillReal, rootReal, id, `skill directory "${dirent.name}"`);

      const skillMd = join(skillReal, 'SKILL.md');
      if (!existsSync(skillMd) || !statSync(skillMd).isFile()) {
        // refusal:by-design human-authority: only a human can author the missing SKILL.md or decide the directory is not a skill
        throw new ComponentCatalogError('missing_skill_md', id, `skill directory "${dirent.name}" has no SKILL.md`);
      }
      const skillMdReal = realpathSync(skillMd);
      confined(skillMdReal, rootReal, id, `SKILL.md of "${dirent.name}"`);

      const frontmatter = parseFrontmatter(readFileSync(skillMdReal, 'utf8'));
      validateSkillEntry(dirent.name, frontmatter);

      const asset = relative(rootReal, skillDir).split(sep).join('/');
      requireAsset(asset, rootReal, id);
      entries.push({
        id,
        kind: 'skill',
        name: frontmatter.name as string,
        description: frontmatter.description as string,
        assets: [asset],
      });
    }
  }

  const markdownTrees: readonly (MarkdownComponentTree | undefined)[] = [
    options.personasRoot === undefined ? undefined : { kind: 'persona', root: options.personasRoot },
    options.subagentsRoot === undefined ? undefined : { kind: 'subagent', root: options.subagentsRoot },
    options.commandsRoot === undefined ? undefined : { kind: 'command', root: options.commandsRoot },
  ];
  for (const tree of markdownTrees) {
    if (tree !== undefined) loadMarkdownTree(tree, rootReal, entries);
  }

  return entries.sort((a, b) => compareStrings(a.id, b.id));
}

/**
 * The shipped presets as data: `minimal` is the workflow skill and `full` is
 * every catalog entry. `full` is derived from the catalog argument, so a new
 * shipped skill is included without a second edit; `minimal` is literal, so a
 * renamed or removed workflow skill is caught when the presets are validated.
 */
export function shippedPresets(catalog: readonly ComponentEntry[]): readonly Preset[] {
  return [
    {
      id: 'minimal',
      name: 'Minimal',
      description: 'The workflow skill only.',
      components: [componentId('skill', 'workflow')],
    },
    {
      id: 'full',
      name: 'Full',
      description: 'Every component the catalog ships.',
      components: catalog.map((entry) => entry.id),
    },
  ];
}

/**
 * Validate preset data against the catalog: preset ids are unique, every
 * preset component exists once, and `full` equals the catalog exactly, order
 * included. A stale preset is a data defect - it would install the wrong set -
 * so it fails loudly instead of yielding a partial preset.
 */
export function validatePresets(catalog: readonly ComponentEntry[], presets: readonly Preset[]): readonly Preset[] {
  const catalogIds = catalog.map((entry) => entry.id);
  const known = new Set(catalogIds);
  const seenPresets = new Set<string>();
  for (const preset of presets) {
    if (seenPresets.has(preset.id)) throw new Error('invalid component presets: duplicate preset id ' + preset.id);
    seenPresets.add(preset.id);
    const seen = new Set<ComponentId>();
    for (const id of preset.components) {
      if (!known.has(id)) throw new Error('invalid component presets: preset ' + preset.id + ' names unknown component ' + id);
      if (seen.has(id)) throw new Error('invalid component presets: preset ' + preset.id + ' repeats component ' + id);
      seen.add(id);
    }
  }
  const full = presets.find((preset) => preset.id === 'full');
  const matchesCatalog =
    full !== undefined &&
    full.components.length === catalogIds.length &&
    full.components.every((id, index) => id === catalogIds[index]);
  if (!matchesCatalog) {
    throw new Error(
      'invalid component presets: full must equal the catalog exactly, got ' +
        (full?.components.length ?? 0) +
        ' of ' +
        catalogIds.length +
        ' entries',
    );
  }
  return presets;
}

/** The shipped presets, validated against the catalog. */
export function loadComponentPresets(catalog: readonly ComponentEntry[]): readonly Preset[] {
  return validatePresets(catalog, shippedPresets(catalog));
}
