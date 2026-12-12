import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildCatalog,
  type SkillCatalogInput,
  type SkillEntry,
} from '../domain/skill-registry.js';

export interface LoadedCatalog {
  entries: SkillEntry[];
  /** Read one catalogued `.md` file as UTF-8 text, confined to its skill dir. */
  readSkillFile(name: string, relPath: string): string;
}

export interface LoadCatalogOptions {
  /** Package root holding `skills/`; defaults relative to this built file (`dist/server/` → repo root). */
  packageRoot?: string;
  projectRoot: string;
}

/** Repo root two levels up from dist/adapters/skill-catalog.js (or src/adapters/ in tests). */
export function defaultPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

interface CollectedSkill {
  input: SkillCatalogInput;
  skillDir: string;
}

function collectSkill(rootReal: string, dirName: string): CollectedSkill {
  const skillDir = join(rootReal, dirName);
  const skillReal = realpathSync(skillDir);
  if (!isInside(skillReal, rootReal)) {
    throw new Error(`skill "${dirName}" escapes its skills root: ${dirName}`);
  }
  const files: SkillCatalogInput['files'] = [];
  let skillMdText: string | undefined;

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `skill "${dirName}" contains a symlink or junction (${entry.name}); symlinked skills are not followed`,
        );
      }
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (extname(entry.name).toLowerCase() !== '.md') continue;
      const real = realpathSync(full);
      if (!isInside(real, skillReal)) {
        throw new Error(`skill "${dirName}" file escapes the skill directory: ${entry.name}`);
      }
      const bytes = readFileSync(real);
      const relPath = full.slice(skillDir.length + 1).split(sep).join('/');
      files.push({
        relPath,
        sha256hex: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.byteLength,
      });
      if (relPath === 'SKILL.md') skillMdText = bytes.toString('utf8');
    }
  }

  walk(skillDir);
  if (skillMdText === undefined) {
    throw new Error(`skill "${dirName}" is missing SKILL.md`);
  }
  return { input: { dirName, files, skillMdText }, skillDir };
}

function collectFrom(root: string, out: CollectedSkill[]): void {
  if (!existsSync(root)) return;
  const rootReal = realpathSync(root);
  const dirents = readdirSync(rootReal, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of dirents) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) {
      throw new Error(
        `skill "${entry.name}" is a symlink or junction; symlinked skills are not followed`,
      );
    }
    if (!entry.isDirectory()) continue;
    out.push(collectSkill(rootReal, entry.name));
  }
}

/**
 * Load the merged skill catalog: canonical package skills from
 * `<packageRoot>/skills/` plus project-local `<projectRoot>/.agents/skills/`
 * when present. Every read stays inside its skill directory (realpath
 * confinement); symlinks/junctions are rejected loudly, never followed.
 */
export function loadCatalog(opts: LoadCatalogOptions): LoadedCatalog {
  const packageRoot = resolve(opts.packageRoot ?? defaultPackageRoot());
  const projectRoot = resolve(opts.projectRoot);
  const collected: CollectedSkill[] = [];
  collectFrom(join(packageRoot, 'skills'), collected);
  collectFrom(join(projectRoot, '.agents', 'skills'), collected);

  const entries = buildCatalog(collected.map((c) => c.input));
  const dirByName = new Map<string, string>();
  const relPathsByName = new Map<string, Set<string>>();
  for (const collectedSkill of collected) {
    const entry = entries.find((e) => e.name === collectedSkill.input.dirName);
    if (!entry) continue;
    dirByName.set(entry.name, collectedSkill.skillDir);
    relPathsByName.set(
      entry.name,
      new Set(entry.resources.map((r) => r.uri.slice(`skill://${entry.name}/`.length))),
    );
  }

  function readSkillFile(name: string, relPath: string): string {
    const skillDir = dirByName.get(name);
    const known = relPathsByName.get(name);
    if (skillDir === undefined || known === undefined) {
      throw new Error(`skill not found: ${name}`);
    }
    const parts = relPath.split('/');
    if (
      relPath.length === 0 ||
      relPath.startsWith('/') ||
      parts.some((part) => part === '' || part === '.' || part === '..') ||
      !known.has(relPath)
    ) {
      throw new Error(`skill file not found: skill://${name}/${relPath}`);
    }
    const candidate = resolve(skillDir, ...parts);
    const skillReal = realpathSync(skillDir);
    if (!isInside(candidate, skillReal)) {
      throw new Error(`skill file escapes the skill directory: skill://${name}/${relPath}`);
    }
    const real = realpathSync(candidate);
    if (!isInside(real, skillReal) || !statSync(real).isFile()) {
      throw new Error(`skill file not found: skill://${name}/${relPath}`);
    }
    return readFileSync(real, 'utf8');
  }

  return { entries, readSkillFile };
}
