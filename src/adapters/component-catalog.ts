import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { componentId, type ComponentEntry, type ComponentId } from '../domain/component-catalog.js';
import { parseFrontmatter, validateSkillEntry } from '../domain/skill-registry.js';

/**
 * The shipped component catalog as data (feature 0077, step 2 of the installer
 * ecosystem). The model is `src/domain/component-catalog.ts`; this adapter is
 * the IO edge that turns the shipped skills tree into entries satisfying it,
 * mirroring `skill-catalog.ts`: every read stays realpath-confined under the
 * repository root, and defects are refused loudly instead of skipped.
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

/**
 * Load the shipped component catalog from the skills tree: one `skill` entry
 * per directory holding a SKILL.md, named and described by its frontmatter
 * exactly as the skill catalog parses it, with the skill directory as its
 * asset. Entries are sorted by id, so the same tree always yields the same
 * catalog. Refuses (typed, closed set) a skill directory without SKILL.md, an
 * asset that is missing, or a path escaping the repository root.
 */
export function loadComponentCatalog(options: LoadComponentCatalogOptions): ComponentEntry[] {
  const rootReal = realpathSync(resolve(options.rootDir));
  const skillsRoot = resolve(options.skillsRoot);
  if (!existsSync(skillsRoot)) return [];
  const skillsReal = realpathSync(skillsRoot);

  const dirents = readdirSync(skillsReal, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name));
  const entries: ComponentEntry[] = [];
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
  return entries.sort((a, b) => compareStrings(a.id, b.id));
}
