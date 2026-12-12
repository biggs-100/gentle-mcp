import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

export const MAX_EVIDENCE_FILE_BYTES = 10 * 1024 * 1024;

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

/**
 * sha256 hex of a file's bytes, confined to the project. A relative ref is
 * resolved against the project root; an absolute ref must already be inside
 * it. Symlinks must also resolve inside the root. Only regular files up to
 * 10 MiB are hashed; errors never include file contents.
 */
export function hashFile(projectRoot: string, ref: string): string {
  const root = resolve(projectRoot);
  const candidate = isAbsolute(ref) ? resolve(ref) : resolve(root, ref);
  if (!isInside(candidate, root)) {
    throw new Error(`evidence file escapes project root: ${ref}`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`evidence file not found: ${ref}`);
  }
  const realRoot = realpathSync(root);
  const real = realpathSync(candidate);
  if (!isInside(real, realRoot)) {
    throw new Error(`evidence file escapes project root: ${ref}`);
  }
  const stat = statSync(real);
  if (!stat.isFile()) {
    throw new Error(`evidence ref is not a regular file: ${ref}`);
  }
  if (stat.size > MAX_EVIDENCE_FILE_BYTES) {
    throw new Error(`evidence file exceeds the 10 MiB limit: ${ref}`);
  }
  return createHash('sha256').update(readFileSync(real)).digest('hex');
}
