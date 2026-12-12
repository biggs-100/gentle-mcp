import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const domainDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/domain');

function domainSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return domainSources(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}

function importSpecifiers(source: string): string[] {
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  specifiers.push(...[...source.matchAll(/import\s+['"]([^'"]+)['"]/g)].map((m) => m[1]));
  specifiers.push(...[...source.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]));
  return specifiers;
}

describe('domain purity guard', () => {
  test('domain files exist to be guarded', () => {
    assert.ok(domainSources(domainDir).length > 0, 'src/domain/** has no TypeScript sources');
  });

  test('domain imports only node stdlib or sibling domain files, so the core stays framework-free', () => {
    for (const file of domainSources(domainDir)) {
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        const where = `${relative(domainDir, file)} imports "${specifier}"`;
        if (specifier.startsWith('node:')) continue;
        assert.ok(specifier.startsWith('.'), `${where}: only node: builtins or relative domain imports are allowed`);
        const target = resolve(dirname(file), specifier);
        assert.ok(!relative(domainDir, target).startsWith('..'), `${where}: relative import escapes src/domain`);
      }
    }
  });
});
