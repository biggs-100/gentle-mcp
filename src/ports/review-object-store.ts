/**
 * Content-addressed store for the bytes a review captures (the patch), so the
 * evidence outlives the transient capture and the worktree that produced it.
 *
 * Inside a git repository the store lives under the git common dir, so every
 * worktree of one repository shares the evidence; outside git it stays in the
 * project's own `.gentle-mcp` folder. A legacy per-project store is still read,
 * but new writes never go there.
 *
 * A stored object's key IS the sha256 of its bytes: bytes are never stored
 * under a key that is not their hash. A review's `diffSha256` is a review
 * identity (the patch plus untracked files), so it is never an object key: it
 * keys a small POINTER that names the object digest instead.
 */
export interface ObjectStoreHealth {
  /** The active objects root: the shared git-common-dir store, or the legacy per-project one on fallback. */
  readonly root: string;
  /**
   * Why the legacy per-project root was used even though this may be a
   * repository: git failed for a reason that does not prove "not a
   * repository". Absent when the active root is the real one.
   */
  readonly fallback?: string;
  /** Objects on disk. */
  readonly total: number;
  /** Objects whose stored bytes still hash to their own key. */
  readonly verified: number;
  /** Digests whose stored bytes no longer hash to their key (never repaired here). */
  readonly corrupted: readonly string[];
  /** Digests whose object exists but could not be read (locked, denied, not a file). */
  readonly unreadable: readonly string[];
  /** Why the store itself could not be listed, when even that failed. */
  readonly error?: string;
}

/** The link from one review identity to the stored patch object. */
export interface PatchLink {
  readonly diffSha256: string;
  /** The object digest the pointer names, when a pointer exists and is readable. */
  readonly object?: string;
  /** The object bytes exist on disk. */
  readonly present: boolean;
  /** The object bytes hash to their own key. */
  readonly verified: boolean;
  /** The pointer or object exists but could not be read; the caller keeps going. */
  readonly unreadable?: boolean;
}

export interface ReviewObjectStore {
  /** Store bytes under their sha256 and return the hex key; the same bytes dedupe to one object. */
  put(projectRoot: string, bytes: Buffer): string;
  /** The stored bytes for a digest, or null when no object exists. */
  get(projectRoot: string, digest: string): Buffer | null;
  has(projectRoot: string, digest: string): boolean;
  /** Every stored object digest. */
  list(projectRoot: string): string[];
  /** Record that `diffSha256`'s patch is the object named by `objectDigest` (a pointer, not an object). */
  putPatch(projectRoot: string, diffSha256: string, objectDigest: string): void;
  /** The object digest `diffSha256`'s pointer names, or null when there is no usable pointer. */
  patchObject(projectRoot: string, diffSha256: string): string | null;
  /** Re-hash every object: counts verified and lists corrupted digests. Read-only. */
  health(projectRoot: string): ObjectStoreHealth;
  /** The pointer/object state of one review identity. Read-only. */
  patchLink(projectRoot: string, diffSha256: string): PatchLink;
}
