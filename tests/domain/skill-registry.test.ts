import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { loadCatalog } from '../../dist/adapters/skill-catalog.js';
import {
  buildCatalog,
  hasSkillRegistryMarker,
  parseFrontmatter,
  renderSkillRegistryIndex,
  validateSkillEntry,
  type SkillCatalogInput,
} from '../../src/domain/skill-registry.ts';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function input(
  dirName: string,
  overrides: Partial<SkillCatalogInput> = {},
): SkillCatalogInput {
  const skillMd = overrides.skillMdText ?? `---\nname: ${dirName}\ndescription: The ${dirName} skill.\n---\n\nBody.\n`;
  return {
    dirName,
    skillMdText: skillMd,
    files: overrides.files ?? [
      { relPath: 'SKILL.md', sha256hex: sha(skillMd), size: Buffer.byteLength(skillMd) },
    ],
  };
}

describe('parseFrontmatter', () => {
  test('reads name and description from the leading block', () => {
    const fm = parseFrontmatter('---\nname: workflow\ndescription: Ship it.\n---\n\n# Body\n');
    assert.equal(fm.name, 'workflow');
    assert.equal(fm.description, 'Ship it.');
  });

  test('strips surrounding single and double quotes from values', () => {
    const fm = parseFrontmatter(`---\nname: "quoted-name"\ndescription: 'single quoted'\n---\n`);
    assert.equal(fm.name, 'quoted-name');
    assert.equal(fm.description, 'single quoted');
  });

  test('collects other keys into extra and keeps name/description out of it', () => {
    const fm = parseFrontmatter('---\nname: x\ndescription: y\nlicense: MIT\nauthor: Ada\n---\n');
    assert.deepEqual(fm.extra, { license: 'MIT', author: 'Ada' });
  });

  test('parses CRLF line endings', () => {
    const fm = parseFrontmatter('---\r\nname: crlf\r\ndescription: Windows lines.\r\n---\r\n\r\nBody\r\n');
    assert.equal(fm.name, 'crlf');
    assert.equal(fm.description, 'Windows lines.');
  });

  test('rejects text that does not begin with a frontmatter block', () => {
    assert.throws(() => parseFrontmatter('# No frontmatter\n'), /must begin with/);
  });

  test('rejects an unterminated frontmatter block', () => {
    assert.throws(() => parseFrontmatter('---\nname: x\ndescription: y\n'), /unterminated/);
  });
});

describe('validateSkillEntry', () => {
  test('accepts a lowercase hyphenated name matching its directory', () => {
    validateSkillEntry('my-skill', { name: 'my-skill', description: 'Does things.' });
  });

  test('rejects an uppercase name', () => {
    assert.throws(
      () => validateSkillEntry('My-Skill', { name: 'My-Skill', description: 'x' }),
      /lowercase letters, digits and single hyphens/,
    );
  });

  test('rejects a name with underscores', () => {
    assert.throws(
      () => validateSkillEntry('my_skill', { name: 'my_skill', description: 'x' }),
      /lowercase letters, digits and single hyphens/,
    );
  });

  test('rejects a name longer than 64 characters and accepts exactly 64', () => {
    const long = 'a'.repeat(65);
    assert.throws(() => validateSkillEntry(long, { name: long, description: 'x' }), /at most 64/);
    const exact = 'a'.repeat(64);
    validateSkillEntry(exact, { name: exact, description: 'x' });
  });

  test('rejects a name that does not match its directory name', () => {
    assert.throws(
      () => validateSkillEntry('other-dir', { name: 'my-skill', description: 'x' }),
      /must match directory name/,
    );
  });

  test('accepts names containing claude/anthropic substrings (no reserved-substring rule)', () => {
    // Pinned decision: SEP-2640 validation has no reserved-substring rule, so
    // this catalog does not invent one; host registries own that policy.
    validateSkillEntry('claude-helper', { name: 'claude-helper', description: 'x' });
  });

  test('requires a non-empty description of at most 1024 characters', () => {
    assert.throws(() => validateSkillEntry('ok-skill', { name: 'ok-skill' }), /description/);
    assert.throws(() => validateSkillEntry('ok-skill', { name: 'ok-skill', description: '  ' }), /description/);
    assert.throws(
      () => validateSkillEntry('ok-skill', { name: 'ok-skill', description: 'x'.repeat(1025) }),
      /at most 1024/,
    );
    validateSkillEntry('ok-skill', { name: 'ok-skill', description: 'x'.repeat(1024) });
  });
});

describe('buildCatalog', () => {
  test('sorts entries by name and resources by path, with sha256: digests and skill:// URIs', () => {
    const guide = 'guide body\n';
    const betaMd = '---\nname: beta\ndescription: B.\n---\n';
    const catalog = buildCatalog([
      input('beta', {
        skillMdText: betaMd,
        files: [{ relPath: 'SKILL.md', sha256hex: sha(betaMd), size: Buffer.byteLength(betaMd) }],
      }),
      input('alpha', {
        files: [
          { relPath: 'references/guide.md', sha256hex: sha(guide), size: Buffer.byteLength(guide) },
          { relPath: 'SKILL.md', sha256hex: 'a'.repeat(64), size: 10 },
        ],
      }),
    ]);
    assert.deepEqual(catalog.map((e) => e.name), ['alpha', 'beta']);
    const alpha = catalog[0];
    assert.equal(alpha.uri, 'skill://alpha/SKILL.md');
    assert.deepEqual(alpha.resources, [
      { uri: 'skill://alpha/SKILL.md', digest: `sha256:${'a'.repeat(64)}`, size: 10 },
      { uri: 'skill://alpha/references/guide.md', digest: `sha256:${sha(guide)}`, size: Buffer.byteLength(guide) },
    ]);
  });

  test('rejects duplicate skill names across inputs', () => {
    assert.throws(() => buildCatalog([input('alpha'), input('alpha')]), /duplicate skill name "alpha"/);
  });

  test('rejects a skill whose files do not include SKILL.md', () => {
    assert.throws(
      () => buildCatalog([input('alpha', { files: [{ relPath: 'other.md', sha256hex: 'b'.repeat(64), size: 1 }] })]),
      /missing SKILL\.md/,
    );
  });

  test('enforces the 512-file cap', () => {
    const files = Array.from({ length: 513 }, (_, i) => ({
      relPath: i === 0 ? 'SKILL.md' : `f${i}.md`,
      sha256hex: 'c'.repeat(64),
      size: 1,
    }));
    assert.throws(() => buildCatalog([input('alpha', { files })]), /512-file/);
  });

  test('enforces the 16 MiB total-size cap', () => {
    const files = [
      { relPath: 'SKILL.md', sha256hex: 'd'.repeat(64), size: 16 * 1024 * 1024 },
      { relPath: 'extra.md', sha256hex: 'e'.repeat(64), size: 1 },
    ];
    assert.throws(() => buildCatalog([input('alpha', { files })]), /16 MiB/);
  });

  test('rejects a malformed sha256 hex digest in a file input', () => {
    assert.throws(
      () => buildCatalog([input('alpha', { files: [{ relPath: 'SKILL.md', sha256hex: 'nope', size: 1 }] })]),
      /sha256/,
    );
  });
});

describe('skill registry index render', () => {
  const fingerprintOf = (rendered: string): string => {
    const match = /fingerprint:sha256:([0-9a-f]{64})/.exec(rendered);
    assert.ok(match, `rendered index must carry a fingerprint:\n${rendered}`);
    return match[1];
  };

  test('skill registry render is deterministic: same catalog renders identical bytes regardless of input order', () => {
    const catalog = buildCatalog([input('beta'), input('alpha')]);
    const reversed = buildCatalog([input('alpha'), input('beta')]);
    assert.equal(renderSkillRegistryIndex(catalog), renderSkillRegistryIndex(reversed));
    assert.equal(renderSkillRegistryIndex(catalog), renderSkillRegistryIndex(catalog));
  });

  test('skill registry render sorts by name and shows name, description, origin and location per entry', () => {
    const rendered = renderSkillRegistryIndex([
      {
        name: 'beta',
        description: 'The beta skill.',
        uri: 'skill://beta/SKILL.md',
        origin: 'project',
        path: '.agents/skills/beta/SKILL.md',
      },
      {
        name: 'alpha',
        description: 'The alpha skill.',
        uri: 'skill://alpha/SKILL.md',
        origin: 'bundled',
        path: 'skill://alpha/SKILL.md',
      },
    ]);
    const alphaAt = rendered.indexOf('`alpha`');
    const betaAt = rendered.indexOf('`beta`');
    assert.ok(alphaAt >= 0 && betaAt > alphaAt, `entries must be name-sorted:\n${rendered}`);
    assert.ok(rendered.includes('The alpha skill.'));
    assert.ok(rendered.includes('The beta skill.'));
    assert.ok(rendered.includes('| bundled |'), `bundled origin must render:\n${rendered}`);
    assert.ok(rendered.includes('| project |'), `project origin must render:\n${rendered}`);
    assert.ok(rendered.includes('`.agents/skills/beta/SKILL.md`'), `project location must render:\n${rendered}`);
    assert.ok(hasSkillRegistryMarker(rendered), 'rendered index must carry the generated marker');
  });

  test('skill registry render falls back to the catalog URI as location when no path is given', () => {
    const rendered = renderSkillRegistryIndex(buildCatalog([input('alpha')]));
    assert.ok(rendered.includes('`skill://alpha/SKILL.md`'), rendered);
  });

  test('skill registry render emits a valid header-only index for an empty catalog', () => {
    const rendered = renderSkillRegistryIndex([]);
    assert.ok(hasSkillRegistryMarker(rendered), rendered);
    assert.ok(rendered.includes('# Skill Registry'), rendered);
    assert.ok(!rendered.includes('skill://'), `empty catalog must list no skills:\n${rendered}`);
    assert.equal(renderSkillRegistryIndex([]), rendered, 'empty render must be deterministic too');
  });

  test('skill registry fingerprint changes when an entry changes and stays stable for identical entries', () => {
    const before = renderSkillRegistryIndex(buildCatalog([input('alpha')]));
    const same = renderSkillRegistryIndex(buildCatalog([input('alpha')]));
    assert.equal(fingerprintOf(before), fingerprintOf(same));
    const changedText = 'changed description\n';
    const changed = renderSkillRegistryIndex(
      buildCatalog([
        input('alpha', {
          skillMdText: `---\nname: alpha\ndescription: Changed.\n---\n`,
          files: [{ relPath: 'SKILL.md', sha256hex: sha(changedText), size: Buffer.byteLength(changedText) }],
        }),
      ]),
    );
    assert.notEqual(fingerprintOf(before), fingerprintOf(changed));
  });

  test('skill registry marker distinguishes generated bytes from hand-written ones', () => {
    assert.equal(hasSkillRegistryMarker('# Mine\n\nhand written registry\n'), false);
    assert.equal(hasSkillRegistryMarker(renderSkillRegistryIndex([])), true);
  });

  test('skill registry marker stays false when prose merely mentions the marker phrase', () => {
    assert.equal(
      hasSkillRegistryMarker('# Mine\n\nThis registry is hand-written and not generated by gentle-mcp.\n'),
      false,
      'a prose mention in the body must never qualify a hand-written file as generated',
    );
    assert.equal(
      hasSkillRegistryMarker('This registry is hand-written and not generated by gentle-mcp.\n\n# Mine\n'),
      false,
      'a prose mention on the first line must never qualify a hand-written file as generated',
    );
    assert.equal(
      hasSkillRegistryMarker('\n\nHand-written; definitely not generated by gentle-mcp.\n'),
      false,
      'leading blank lines must not let a prose mention qualify',
    );
  });

  test('skill registry marker stays true for a generated header with a hand-edited body', () => {
    const rendered = renderSkillRegistryIndex(buildCatalog([input('alpha')]));
    const handEditedBody = rendered.replace('# Skill Registry', '# My edited title');
    assert.equal(hasSkillRegistryMarker(handEditedBody), true, 'header intact + hand-edited body stays refreshable');
    assert.equal(hasSkillRegistryMarker(`${rendered}\nhand edit\n`), true);
    assert.equal(hasSkillRegistryMarker(`\n\n${rendered}`), true, 'leading blank lines before the header are tolerated');
    assert.equal(
      hasSkillRegistryMarker(rendered.replace(/\n/g, '\r\n')),
      true,
      'CRLF line endings must not break header anchoring',
    );
  });
});

function skillDir(root: string, name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, ...rel.split('/'));
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

const skillMd = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`;

describe('loadCatalog adapter', () => {
  test('loads package and project skills with correct digest, size, URI, and ignores non-.md files', () => {
    const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-catalog-'));
    const packageRoot = join(base, 'pkg');
    const projectRoot = join(base, 'project');
    const guide = 'the guide\n';
    skillDir(join(packageRoot, 'skills'), 'alpha', {
      'SKILL.md': skillMd('alpha'),
      'references/guide.md': guide,
      'notes.txt': 'not markdown',
    });
    skillDir(join(projectRoot, '.agents', 'skills'), 'beta', { 'SKILL.md': skillMd('beta') });

    const catalog = loadCatalog({ packageRoot, projectRoot });
    assert.deepEqual(catalog.entries.map((e) => e.name), ['alpha', 'beta']);
    const alpha = catalog.entries[0];
    assert.equal(alpha.uri, 'skill://alpha/SKILL.md');
    const guideEntry = alpha.resources.find((r) => r.uri === 'skill://alpha/references/guide.md');
    assert.equal(guideEntry?.digest, `sha256:${sha(guide)}`);
    assert.equal(guideEntry?.size, Buffer.byteLength(guide));
    assert.equal(alpha.resources.some((r) => r.uri.includes('notes.txt')), false, 'non-.md files must be ignored');
    assert.equal(catalog.readSkillFile('alpha', 'references/guide.md'), guide);
    assert.throws(() => catalog.readSkillFile('alpha', '../outside.md'), /escapes|not/);
    assert.throws(() => catalog.readSkillFile('alpha', 'missing.md'), /not/);
  });

  test('rejects a skill directory without SKILL.md', () => {
    const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-catalog-'));
    const packageRoot = join(base, 'pkg');
    const projectRoot = join(base, 'project');
    mkdirSync(projectRoot, { recursive: true });
    skillDir(join(packageRoot, 'skills'), 'gamma', { 'only.md': 'no manifest here\n' });
    assert.throws(() => loadCatalog({ packageRoot, projectRoot }), /missing SKILL\.md/);
  });

  test('rejects a junction escaping the skill directory, loudly', () => {
    const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-catalog-'));
    const packageRoot = join(base, 'pkg');
    const projectRoot = join(base, 'project');
    mkdirSync(projectRoot, { recursive: true });
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'escape.md'), 'escaped\n');
    const dir = skillDir(join(packageRoot, 'skills'), 'delta', { 'SKILL.md': skillMd('delta') });
    symlinkSync(outside, join(dir, 'linked'), 'junction');
    assert.throws(() => loadCatalog({ packageRoot, projectRoot }), /symlink/);
  });

  test('rejects the same skill name in package and project sources', () => {
    const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-catalog-'));
    const packageRoot = join(base, 'pkg');
    const projectRoot = join(base, 'project');
    skillDir(join(packageRoot, 'skills'), 'alpha', { 'SKILL.md': skillMd('alpha') });
    skillDir(join(projectRoot, '.agents', 'skills'), 'alpha', { 'SKILL.md': skillMd('alpha') });
    assert.throws(() => loadCatalog({ packageRoot, projectRoot }), /duplicate skill name "alpha"/);
  });

  test('defaults packageRoot to the canonical skills of this package', () => {
    const base = mkdtempSync(join(tmpdir(), 'gentle-mcp-catalog-'));
    const projectRoot = join(base, 'project');
    mkdirSync(projectRoot, { recursive: true });
    const catalog = loadCatalog({ projectRoot });
    const workflow = catalog.entries.find((e) => e.name === 'workflow');
    assert.ok(workflow, 'canonical workflow skill must load with the default packageRoot');
    assert.ok(workflow.resources.some((r) => r.uri === 'skill://workflow/references/transitions.md'));
  });
});
