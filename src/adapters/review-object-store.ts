import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import type { ObjectStoreHealth, PatchLink, ReviewObjectStore } from '../ports/review-object-store.js';

const STATE_DIR = '.gentle-mcp';
const OBJECTS_DIR = 'objects';
const SHA256_DIR = 'sha256';
const PATCHES_DIR = 'patches';

/** A digest is exactly a lowercase sha256 hex: it can never carry a path segment. */
const DIGEST = /^[0-9a-f]{64}$/;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireDigest(digest: string): string {
  if (!DIGEST.test(digest)) {
    throw new Error(
      `not a sha256 digest: ${JSON.stringify(digest)}; pass a 64-hex digest or a review id (run gentle-mcp doctor to list them)`,
    );
  }
  return digest;
}

/**
 * A path confined under `<project>/.gentle-mcp/objects/<kind>/`, the same
 * containment `JsonStateStore.statePath` enforces for the state file. The
 * digest is validated hex first, so the resolve check is a last-resort guard.
 */
function confinedPath(projectRoot: string, kind: string, name: string): string {
  const dir = resolve(resolve(projectRoot), STATE_DIR, OBJECTS_DIR, kind);
  if (name === '') return dir;
  const path = resolve(dir, name);
  if (path !== join(dir, name) || !path.startsWith(dir + sep)) {
    throw new Error(`object path escapes the project store: ${path}; run gentle-mcp doctor to inspect the store`);
  }
  return path;
}

/** Write atomically through a sibling temp file, the state store's convention. */
function writeAtomic(path: string, bytes: Buffer): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Temp already gone; surface the original error.
    }
    throw error;
  }
}

/** Filesystem CAS: objects at `.gentle-mcp/objects/sha256/<hex>`, pointers at `.gentle-mcp/objects/patches/<diffSha256>`. */
export class FileReviewObjectStore implements ReviewObjectStore {
  put(projectRoot: string, bytes: Buffer): string {
    const digest = sha256(bytes);
    const path = confinedPath(projectRoot, SHA256_DIR, digest);
    // Dedupe by digest: identical bytes leave one object. A file already at
    // the key is rewritten only when it does not hash to its own key.
    if (existsSync(path) && sha256(readFileSync(path)) === digest) return digest;
    writeAtomic(path, bytes);
    return digest;
  }

  get(projectRoot: string, digest: string): Buffer | null {
    const path = confinedPath(projectRoot, SHA256_DIR, requireDigest(digest));
    return existsSync(path) ? readFileSync(path) : null;
  }

  has(projectRoot: string, digest: string): boolean {
    return existsSync(confinedPath(projectRoot, SHA256_DIR, requireDigest(digest)));
  }

  list(projectRoot: string): string[] {
    const dir = confinedPath(projectRoot, SHA256_DIR, '');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
    return readdirSync(dir)
      .filter((name) => DIGEST.test(name))
      .sort();
  }

  putPatch(projectRoot: string, diffSha256: string, objectDigest: string): void {
    requireDigest(objectDigest);
    const path = confinedPath(projectRoot, PATCHES_DIR, requireDigest(diffSha256));
    writeAtomic(path, Buffer.from(`${objectDigest}\n`, 'utf8'));
  }

  patchObject(projectRoot: string, diffSha256: string): string | null {
    const path = confinedPath(projectRoot, PATCHES_DIR, requireDigest(diffSha256));
    if (!existsSync(path)) return null;
    const digest = readFileSync(path, 'utf8').trim();
    return DIGEST.test(digest) ? digest : null;
  }

  health(projectRoot: string): ObjectStoreHealth {
    // A broken store must never take the whole doctor report down with it:
    // an unlistable store is reported, an unreadable object is counted, and
    // only an object that reads but does not hash to its key is corrupted.
    let digests: string[];
    try {
      digests = this.list(projectRoot);
    } catch (error) {
      return { total: 0, verified: 0, corrupted: [], unreadable: [], error: error instanceof Error ? error.message : String(error) };
    }
    const corrupted: string[] = [];
    const unreadable: string[] = [];
    for (const digest of digests) {
      const path = confinedPath(projectRoot, SHA256_DIR, digest);
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        unreadable.push(digest);
        continue;
      }
      if (sha256(bytes) !== digest) corrupted.push(digest);
    }
    return { total: digests.length, verified: digests.length - corrupted.length - unreadable.length, corrupted, unreadable };
  }

  patchLink(projectRoot: string, diffSha256: string): PatchLink {
    // Read-only diagnosis: an unreadable pointer or object is reported, never
    // thrown, so one damaged entry cannot take the whole doctor report down.
    let object: string | null;
    try {
      object = this.patchObject(projectRoot, diffSha256);
    } catch {
      return { diffSha256, present: false, verified: false, unreadable: true };
    }
    if (object === null) return { diffSha256, present: false, verified: false };
    let bytes: Buffer | null;
    try {
      bytes = this.get(projectRoot, object);
    } catch {
      return { diffSha256, object, present: false, verified: false, unreadable: true };
    }
    if (bytes === null) return { diffSha256, object, present: false, verified: false };
    return { diffSha256, object, present: true, verified: sha256(bytes) === object };
  }
}
