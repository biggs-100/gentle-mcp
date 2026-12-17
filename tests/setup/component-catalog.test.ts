import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPONENT_CATALOG_REFUSALS,
  ComponentCatalogError,
  loadComponentCatalog,
} from '../../dist/adapters/component-catalog.js';
import type { ComponentEntry } from '../../src/domain/component-catalog.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const tempRoots: string[] = [];
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gentle-mcp-components-'));
  tempRoots.push(dir);
  return dir;
}

/** Write one valid fixture skill: a directory holding a SKILL.md with frontmatter. */
function writeSkill(rootDir: string, name: string, description = `Trigger: the ${name} fixture skill.`): void {
  const dir = join(rootDir, 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
}

function load(rootDir: string): readonly ComponentEntry[] {
  return loadComponentCatalog({ skillsRoot: join(rootDir, 'skills'), rootDir });
}

/** The drift check the shipped-tree tests and the fixtures share: ids match exactly. */
function assertNoDrift(rootDir: string, expectedIds: readonly string[]): void {
  assert.deepEqual(load(rootDir).map((entry) => entry.id), [...expectedIds].sort());
}

/** Top-level skill directories the shipped tree actually holds. */
function shippedSkillNames(rootDir: string): string[] {
  return readdirSync(join(rootDir, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * The ids SKILLS.md lists, read from its generated table rows
 * (`| <name> | <trigger> | skills/<name>/SKILL.md |`). A row that names a
 * different directory than its path is a failure, not a skipped line, so a
 * format change cannot silently shrink this list.
 */
function idsFromSkillsIndex(rootDir: string): string[] {
  const ids: string[] = [];
  for (const row of readFileSync(join(rootDir, 'SKILLS.md'), 'utf8').split(/\r?\n/)) {
    const match = /^\|\s*([^|]+?)\s*\|.*\|\s*skills\/([^/|]+)\/SKILL\.md\s*\|\s*$/.exec(row);
    if (match === null) continue;
    assert.equal(match[1], match[2], `SKILLS.md names "${match[1]}" but points at skills/${match[2]}/SKILL.md`);
    ids.push(`skill/${match[2]}`);
  }
  return ids;
}

function isCatalogError(error: unknown, code: string, componentId: string): boolean {
  assert.ok(error instanceof ComponentCatalogError, `expected ComponentCatalogError, got ${String(error)}`);
  assert.equal(error.code, code);
  assert.equal(error.componentId, componentId);
  return true;
}

describe('shipped component catalog', () => {
  test('every skill directory under skills/ appears, with SKILL.md as its asset', () => {
    const catalog = load(root);
    const names = shippedSkillNames(root);
    assert.ok(names.length > 0, 'the shipped skills tree is empty; an empty walk is never a pass');
    assert.deepEqual(catalog.map((entry) => entry.name), names);
    for (const entry of catalog) {
      assert.equal(entry.kind, 'skill');
      assert.equal(entry.id, `skill/${entry.name}`);
      assert.deepEqual([...entry.assets], [`skills/${entry.name}`]);
      assert.ok(existsSync(join(root, 'skills', entry.name, 'SKILL.md')), `${entry.id} has no SKILL.md on disk`);
    }
  });

  test('every asset the catalog names exists and stays repo-relative', () => {
    const catalog = load(root);
    assert.ok(catalog.length > 0);
    for (const entry of catalog) {
      assert.ok(entry.assets.length > 0, `${entry.id} names no asset`);
      for (const asset of entry.assets) {
        assert.ok(!asset.startsWith('/') && !asset.split('/').includes('..'), `${entry.id} asset "${asset}" is not repo-relative`);
        assert.ok(existsSync(join(root, asset)), `${entry.id} asset "${asset}" does not exist`);
      }
    }
  });

  test('the catalog ids equal the ids SKILLS.md lists', () => {
    const listed = idsFromSkillsIndex(root);
    assert.ok(listed.length > 0, 'SKILLS.md listed no skill ids; the parser or the file is broken');
    assert.deepEqual(load(root).map((entry) => entry.id).sort(), listed.sort());
  });

  test('the catalog description is the SKILL.md frontmatter description', () => {
    const catalog = load(root);
    const workflow = catalog.find((entry) => entry.id === 'skill/workflow');
    assert.ok(workflow !== undefined, 'skill/workflow is not in the shipped catalog');
    const skillMd = readFileSync(join(root, 'skills', 'workflow', 'SKILL.md'), 'utf8');
    const description = /^description:\s*(.+)$/m.exec(skillMd)?.[1];
    assert.ok(description !== undefined);
    assert.equal(workflow.description, description.trim());
  });
});

describe('component catalog drift detection on a fixture', () => {
  test('a matching fixture tree loads sorted entries with repo-relative assets', () => {
    const dir = sandbox();
    writeSkill(dir, 'zeta');
    writeSkill(dir, 'alpha');
    assertNoDrift(dir, ['skill/alpha', 'skill/zeta']);
    const catalog = load(dir);
    assert.deepEqual(catalog.map((entry) => [...entry.assets]), [['skills/alpha'], ['skills/zeta']]);
    assert.equal(catalog[0]?.description, 'Trigger: the alpha fixture skill.');
  });

  test('an extra skill directory fails the drift check', () => {
    const dir = sandbox();
    writeSkill(dir, 'alpha');
    writeSkill(dir, 'beta');
    assertNoDrift(dir, ['skill/alpha', 'skill/beta']);
    assert.throws(() => assertNoDrift(dir, ['skill/alpha']), /deep-equal/);
  });

  test('a missing skill directory fails the drift check', () => {
    const dir = sandbox();
    writeSkill(dir, 'alpha');
    assertNoDrift(dir, ['skill/alpha']);
    assert.throws(() => assertNoDrift(dir, ['skill/alpha', 'skill/beta']), /deep-equal/);
  });
});

describe('component catalog refusals', () => {
  test('the catalog refusal codes are a closed set', () => {
    assert.deepEqual([...COMPONENT_CATALOG_REFUSALS], ['missing_skill_md', 'missing_asset', 'asset_escapes_root']);
  });

  test('a skill directory without SKILL.md is refused as missing_skill_md', () => {
    const dir = sandbox();
    writeSkill(dir, 'alpha');
    mkdirSync(join(dir, 'skills', 'empty'));
    assert.throws(
      () => load(dir),
      (error: unknown) => isCatalogError(error, 'missing_skill_md', 'skill/empty'),
    );
  });

  test('a skill entry whose asset path is missing is refused as missing_asset', (t) => {
    const dir = sandbox();
    mkdirSync(join(dir, 'skills'));
    try {
      symlinkSync(join(dir, 'gone'), join(dir, 'skills', 'ghost'), 'junction');
    } catch (error) {
      t.skip(`dangling junction creation unavailable on this host (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    assert.throws(
      () => load(dir),
      (error: unknown) => isCatalogError(error, 'missing_asset', 'skill/ghost'),
    );
  });

  test('a skills root outside the repository root is refused as asset_escapes_root', () => {
    const outside = sandbox();
    writeSkill(outside, 'alpha');
    const rootDir = sandbox();
    assert.throws(
      () => loadComponentCatalog({ skillsRoot: join(outside, 'skills'), rootDir }),
      (error: unknown) => isCatalogError(error, 'asset_escapes_root', 'skill/alpha'),
    );
  });

  test('a skill directory that resolves outside the repository root is refused as asset_escapes_root', (t) => {
    const outside = sandbox();
    writeSkill(outside, 'alpha');
    const rootDir = sandbox();
    mkdirSync(join(rootDir, 'skills'));
    try {
      symlinkSync(join(outside, 'skills', 'alpha'), join(rootDir, 'skills', 'alpha'), 'junction');
    } catch (error) {
      t.skip(`junction creation unavailable on this host (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    assert.throws(
      () => load(rootDir),
      (error: unknown) => isCatalogError(error, 'asset_escapes_root', 'skill/alpha'),
    );
  });
});
