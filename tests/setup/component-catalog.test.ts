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
  loadComponentPresets,
  shippedPresets,
  validatePresets,
} from '../../dist/adapters/component-catalog.js';
import type { ComponentEntry, Preset } from '../../src/domain/component-catalog.ts';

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

/** Write one fixture persona: a plain Markdown file under personas/. */
function writePersona(rootDir: string, name: string, text = `Keep replies concise for ${name}.\n`): void {
  const dir = join(rootDir, 'personas');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), text);
}

function loadWithPersonas(rootDir: string): readonly ComponentEntry[] {
  return loadComponentCatalog({
    skillsRoot: join(rootDir, 'skills'),
    rootDir,
    personasRoot: join(rootDir, 'personas'),
  });
}

/** Persona ids the tree yields, sorted, for the drift check. */
function personaIds(rootDir: string): string[] {
  return loadWithPersonas(rootDir)
    .filter((entry) => entry.kind === 'persona')
    .map((entry) => entry.id)
    .sort();
}

/** Write one fixture Markdown component file under a tree such as subagents/. */
function writeMarkdownComponent(rootDir: string, tree: string, name: string, text = `The ${name} fixture.\n`): void {
  const dir = join(rootDir, tree);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), text);
}

/** Load every kind the loader knows, with each tree rooted under the sandbox. */
function loadWithAllKinds(rootDir: string): readonly ComponentEntry[] {
  return loadComponentCatalog({
    skillsRoot: join(rootDir, 'skills'),
    rootDir,
    subagentsRoot: join(rootDir, 'subagents'),
    commandsRoot: join(rootDir, 'commands'),
  });
}

/** Ids of one kind the trees yield, sorted, for the drift check. */
function kindIds(rootDir: string, kind: 'subagent' | 'command'): string[] {
  return loadWithAllKinds(rootDir)
    .filter((entry) => entry.kind === kind)
    .map((entry) => entry.id)
    .sort();
}

/** The Markdown file stems a shipped tree actually holds. */
function markdownNames(rootDir: string, tree: string): string[] {
  return readdirSync(join(rootDir, tree), { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -'.md'.length))
    .sort();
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

describe('shipped persona catalog', () => {
  test('every personas/*.md appears, with its file as asset and a first-line description', () => {
    const catalog = loadWithPersonas(root).filter((entry) => entry.kind === 'persona');
    const names = readdirSync(join(root, 'personas'), { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -'.md'.length))
      .sort();
    assert.ok(names.length > 0, 'the shipped personas tree is empty; an empty walk is never a pass');
    assert.deepEqual(catalog.map((entry) => entry.name), names);
    for (const entry of catalog) {
      assert.equal(entry.id, `persona/${entry.name}`);
      assert.deepEqual([...entry.assets], [`personas/${entry.name}.md`]);
      assert.ok(entry.description.length > 0, `${entry.id} has an empty description`);
    }
  });
});

describe('shipped subagent and command catalog', () => {
  test('every subagents/*.md appears, with its file as asset and a first-line description', () => {
    const catalog = loadWithAllKinds(root).filter((entry) => entry.kind === 'subagent');
    const names = markdownNames(root, 'subagents');
    assert.ok(names.length > 0, 'the shipped subagents tree is empty; an empty walk is never a pass');
    assert.deepEqual(catalog.map((entry) => entry.name), names);
    for (const entry of catalog) {
      assert.equal(entry.id, `subagent/${entry.name}`);
      assert.deepEqual([...entry.assets], [`subagents/${entry.name}.md`]);
      assert.ok(entry.description.length > 0, `${entry.id} has an empty description`);
      for (const asset of entry.assets) assert.ok(existsSync(join(root, asset)), `${entry.id} asset "${asset}" does not exist`);
    }
  });

  test('every commands/*.md appears, with its file as asset and a first-line description', () => {
    const catalog = loadWithAllKinds(root).filter((entry) => entry.kind === 'command');
    const names = markdownNames(root, 'commands');
    assert.ok(names.length > 0, 'the shipped commands tree is empty; an empty walk is never a pass');
    assert.deepEqual(catalog.map((entry) => entry.name), names);
    for (const entry of catalog) {
      assert.equal(entry.id, `command/${entry.name}`);
      assert.deepEqual([...entry.assets], [`commands/${entry.name}.md`]);
      assert.ok(entry.description.length > 0, `${entry.id} has an empty description`);
      for (const asset of entry.assets) assert.ok(existsSync(join(root, asset)), `${entry.id} asset "${asset}" does not exist`);
    }
  });

  test('without the subagent and command roots, no subagent or command entries load', () => {
    const dir = sandbox();
    writeMarkdownComponent(dir, 'subagents', 'explorer');
    writeMarkdownComponent(dir, 'commands', 'check');
    assert.deepEqual(load(dir), []);
  });
});

describe('subagent and command drift detection on a fixture', () => {
  test('a matching fixture tree loads sorted entries with repo-relative assets', () => {
    const dir = sandbox();
    writeMarkdownComponent(dir, 'subagents', 'zeta');
    writeMarkdownComponent(dir, 'subagents', 'alpha');
    assert.deepEqual(kindIds(dir, 'subagent'), ['subagent/alpha', 'subagent/zeta']);
    const catalog = loadWithAllKinds(dir).filter((entry) => entry.kind === 'subagent');
    assert.deepEqual(catalog.map((entry) => [...entry.assets]), [['subagents/alpha.md'], ['subagents/zeta.md']]);
    assert.equal(catalog[0]?.description, 'The alpha fixture.');
  });

  test('an extra subagent file fails the drift check', () => {
    const dir = sandbox();
    writeMarkdownComponent(dir, 'subagents', 'alpha');
    writeMarkdownComponent(dir, 'subagents', 'beta');
    assert.deepEqual(kindIds(dir, 'subagent'), ['subagent/alpha', 'subagent/beta']);
    assert.throws(() => assert.deepEqual(kindIds(dir, 'subagent'), ['subagent/alpha']), /deep-equal/);
  });

  test('a missing subagent file fails the drift check', () => {
    const dir = sandbox();
    writeMarkdownComponent(dir, 'subagents', 'alpha');
    assert.deepEqual(kindIds(dir, 'subagent'), ['subagent/alpha']);
    assert.throws(() => assert.deepEqual(kindIds(dir, 'subagent'), ['subagent/alpha', 'subagent/beta']), /deep-equal/);
  });

  test('an extra command file fails the drift check', () => {
    const dir = sandbox();
    writeMarkdownComponent(dir, 'commands', 'alpha');
    writeMarkdownComponent(dir, 'commands', 'beta');
    assert.deepEqual(kindIds(dir, 'command'), ['command/alpha', 'command/beta']);
    assert.throws(() => assert.deepEqual(kindIds(dir, 'command'), ['command/alpha']), /deep-equal/);
  });

  test('a missing command file fails the drift check', () => {
    const dir = sandbox();
    writeMarkdownComponent(dir, 'commands', 'alpha');
    assert.deepEqual(kindIds(dir, 'command'), ['command/alpha']);
    assert.throws(() => assert.deepEqual(kindIds(dir, 'command'), ['command/alpha', 'command/beta']), /deep-equal/);
  });
});

describe('subagent and command catalog refusals', () => {
  test('a subagents root outside the repository root is refused as asset_escapes_root', () => {
    const outside = sandbox();
    writeMarkdownComponent(outside, 'subagents', 'alpha');
    const rootDir = sandbox();
    assert.throws(
      () =>
        loadComponentCatalog({
          skillsRoot: join(rootDir, 'skills'),
          rootDir,
          subagentsRoot: join(outside, 'subagents'),
        }),
      (error: unknown) => isCatalogError(error, 'asset_escapes_root', 'subagent/alpha'),
    );
  });

  test('a commands root outside the repository root is refused as asset_escapes_root', () => {
    const outside = sandbox();
    writeMarkdownComponent(outside, 'commands', 'alpha');
    const rootDir = sandbox();
    assert.throws(
      () =>
        loadComponentCatalog({
          skillsRoot: join(rootDir, 'skills'),
          rootDir,
          commandsRoot: join(outside, 'commands'),
        }),
      (error: unknown) => isCatalogError(error, 'asset_escapes_root', 'command/alpha'),
    );
  });
});

describe('persona component loading on a fixture', () => {
  test('a persona entry loads from a fixture tree with its file as asset', () => {
    const dir = sandbox();
    writePersona(dir, 'neutral', 'Keep replies concise.\nState uncertainty plainly.\n');
    const catalog = loadWithPersonas(dir);
    assert.deepEqual(catalog.map((entry) => entry.id), ['persona/neutral']);
    const entry = catalog[0];
    assert.equal(entry?.kind, 'persona');
    assert.equal(entry?.name, 'neutral');
    assert.deepEqual([...(entry?.assets ?? [])], ['personas/neutral.md']);
    assert.equal(entry?.description, 'Keep replies concise.');
  });

  test('the description is the first non-empty line, truncated at 160 characters', () => {
    const dir = sandbox();
    writePersona(dir, 'long', `\n\n${'x'.repeat(200)}\nsecond line\n`);
    assert.equal(loadWithPersonas(dir)[0]?.description, `${'x'.repeat(157)}...`);
  });

  test('a persona file with no text has an empty description instead of failing the load', () => {
    const dir = sandbox();
    writePersona(dir, 'blank', '');
    assert.equal(loadWithPersonas(dir)[0]?.description, '');
  });

  test('without personasRoot no persona entries load, so existing callers are unchanged', () => {
    const dir = sandbox();
    writePersona(dir, 'neutral');
    assert.deepEqual(load(dir), []);
  });

  test('an extra persona file fails the drift check', () => {
    const dir = sandbox();
    writePersona(dir, 'alpha');
    writePersona(dir, 'beta');
    assert.deepEqual(personaIds(dir), ['persona/alpha', 'persona/beta']);
    assert.throws(() => assert.deepEqual(personaIds(dir), ['persona/alpha']), /deep-equal/);
  });

  test('a missing persona file fails the drift check', () => {
    const dir = sandbox();
    writePersona(dir, 'alpha');
    assert.deepEqual(personaIds(dir), ['persona/alpha']);
    assert.throws(() => assert.deepEqual(personaIds(dir), ['persona/alpha', 'persona/beta']), /deep-equal/);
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

  test('a persona file whose asset is missing is refused as missing_asset', (t) => {
    const dir = sandbox();
    mkdirSync(join(dir, 'personas'));
    try {
      symlinkSync(join(dir, 'gone'), join(dir, 'personas', 'ghost.md'), 'junction');
    } catch (error) {
      t.skip(`dangling junction creation unavailable on this host (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    assert.throws(
      () => loadWithPersonas(dir),
      (error: unknown) => isCatalogError(error, 'missing_asset', 'persona/ghost'),
    );
  });

  test('a personas root outside the repository root is refused as asset_escapes_root', () => {
    const outside = sandbox();
    writePersona(outside, 'alpha');
    const rootDir = sandbox();
    assert.throws(
      () =>
        loadComponentCatalog({
          skillsRoot: join(rootDir, 'skills'),
          rootDir,
          personasRoot: join(outside, 'personas'),
        }),
      (error: unknown) => isCatalogError(error, 'asset_escapes_root', 'persona/alpha'),
    );
  });

  test('a personas root that resolves outside the repository root is refused as asset_escapes_root', (t) => {
    const outside = sandbox();
    writePersona(outside, 'alpha');
    const rootDir = sandbox();
    try {
      symlinkSync(join(outside, 'personas'), join(rootDir, 'personas'), 'junction');
    } catch (error) {
      t.skip(`junction creation unavailable on this host (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    assert.throws(
      () => loadWithPersonas(rootDir),
      (error: unknown) => isCatalogError(error, 'asset_escapes_root', 'persona/alpha'),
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

describe('shipped component presets', () => {
  test('minimal is the workflow skill and full is exactly the catalog', () => {
    const catalog = load(root);
    const presets = loadComponentPresets(catalog);
    const minimal = presets.find((preset) => preset.id === 'minimal');
    const full = presets.find((preset) => preset.id === 'full');
    assert.ok(minimal !== undefined, 'the shipped presets have no minimal');
    assert.ok(full !== undefined, 'the shipped presets have no full');
    assert.deepEqual([...minimal.components], ['skill/workflow']);
    assert.deepEqual([...full.components], catalog.map((entry) => entry.id));
    assert.ok(catalog.length > minimal.components.length, 'full must be wider than minimal for this pin to mean anything');
  });

  test('full tracks the catalog it is given, not a frozen list', () => {
    const dir = sandbox();
    writeSkill(dir, 'zeta');
    writeSkill(dir, 'alpha');
    const full = shippedPresets(load(dir)).find((preset) => preset.id === 'full');
    assert.deepEqual([...(full?.components ?? [])], ['skill/alpha', 'skill/zeta']);
  });

  test('a preset naming a component the catalog lost is refused', () => {
    const dir = sandbox();
    writeSkill(dir, 'testing');
    assert.throws(
      () => loadComponentPresets(load(dir)),
      /invalid component presets: preset minimal names unknown component skill\/workflow/,
    );
  });
});

describe('validating preset data', () => {
  const fixtureCatalog: readonly ComponentEntry[] = [
    { id: 'skill/alpha', kind: 'skill', name: 'alpha', description: 'a', assets: ['skills/alpha'] },
    { id: 'skill/beta', kind: 'skill', name: 'beta', description: 'b', assets: ['skills/beta'] },
  ];
  const goodPresets = (): Preset[] => [
    { id: 'minimal', name: 'Minimal', description: 'm', components: ['skill/alpha'] },
    { id: 'full', name: 'Full', description: 'f', components: ['skill/alpha', 'skill/beta'] },
  ];

  test('a consistent preset set is returned unchanged', () => {
    const presets = goodPresets();
    assert.deepEqual(validatePresets(fixtureCatalog, presets), presets);
  });

  test('a duplicate preset id is refused', () => {
    assert.throws(
      () => validatePresets(fixtureCatalog, [...goodPresets(), { ...goodPresets()[0]! }]),
      /invalid component presets: duplicate preset id minimal/,
    );
  });

  test('a preset repeating one component is refused', () => {
    const presets = goodPresets().map((preset) =>
      preset.id === 'minimal' ? { ...preset, components: ['skill/alpha', 'skill/alpha'] } : preset,
    );
    assert.throws(
      () => validatePresets(fixtureCatalog, presets),
      /invalid component presets: preset minimal repeats component skill\/alpha/,
    );
  });

  test('a full preset that does not equal the catalog is refused', () => {
    const presets = goodPresets().map((preset) =>
      preset.id === 'full' ? { ...preset, components: ['skill/alpha'] } : preset,
    );
    assert.throws(() => validatePresets(fixtureCatalog, presets), /invalid component presets: full must equal the catalog/);
  });
});
