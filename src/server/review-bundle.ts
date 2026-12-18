import { createHash } from 'node:crypto';

import { JsonStateStore } from '../adapters/json-state-store.js';
import { FileReviewObjectStore } from '../adapters/review-object-store.js';
import {
  initialState,
  parseProjectState,
  parseProjectStateSalvagingReviews,
  withReviews,
} from '../domain/project-state.js';
import { verifyReviewEvidence, type Review } from '../domain/review.js';
import type { ReviewObjectStore } from '../ports/review-object-store.js';

/**
 * One review's verified evidence as one portable file (v1): the review entry
 * plus the single patch object its `diffSha256` points at. Deliberately narrow:
 * a named patch field, never a generic objects array, so an import can only
 * relink the one object the review's identity names.
 */
export interface ReviewBundle {
  readonly format: 'gentle-mcp.review-bundle';
  readonly version: 1;
  readonly exportedAt: string;
  readonly review: Review;
  readonly patch: { readonly digest: string; readonly base64: string };
}

const FORMAT = 'gentle-mcp.review-bundle';
const VERSION = 1;
const DIGEST = /^[0-9a-f]{64}$/;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read one review's stored evidence into a bundle, refusing anything that does
 * not verify: a bundle only carries evidence both the object store and the
 * evidence chain still agree on. State is read through the SALVAGED parser so a
 * damaged sibling entry does not hide the review being exported.
 */
export function exportReviewBundle(
  projectPath: string,
  reviewId: string,
  now: Date,
  store: JsonStateStore = new JsonStateStore(),
  objects: ReviewObjectStore = new FileReviewObjectStore(),
): { bundle: ReviewBundle; json: string } {
  const raw = store.readRaw(projectPath);
  if (raw === null) throw new Error(`no project state for ${reviewId}; run gentle-mcp doctor to inspect it`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`cannot read project state for ${reviewId}: ${message(error)}; run gentle-mcp doctor`);
  }
  const review = parseProjectStateSalvagingReviews(parsed).state.reviews.find((candidate) => candidate.id === reviewId);
  if (review === undefined) throw new Error(`review not found: ${reviewId}; run gentle-mcp doctor to list stored reviews`);

  let object: string | null;
  try {
    object = objects.patchObject(projectPath, review.diffSha256);
  } catch (error) {
    throw new Error(`cannot read the stored patch pointer for ${reviewId}: ${message(error)}; run gentle-mcp doctor`);
  }
  if (object === null) {
    throw new Error(`no stored patch for ${reviewId}; run gentle-mcp doctor to inspect the object store`);
  }
  let bytes: Buffer | null;
  try {
    bytes = objects.get(projectPath, object);
  } catch (error) {
    throw new Error(`cannot read stored patch object ${object} for ${reviewId}: ${message(error)}; run gentle-mcp doctor`);
  }
  if (bytes === null) {
    throw new Error(`stored patch object ${object} is missing for ${reviewId}; run gentle-mcp doctor to inspect the object store`);
  }
  if (sha256(bytes) !== object) {
    throw new Error(`stored patch for ${reviewId} is corrupted: object ${object} does not hash to its key; run gentle-mcp doctor`);
  }
  if (!verifyReviewEvidence(review)) {
    throw new Error(`review ${reviewId} has a broken evidence chain; run gentle-mcp doctor before exporting`);
  }

  const bundle: ReviewBundle = {
    format: FORMAT,
    version: VERSION,
    exportedAt: now.toISOString(),
    review,
    patch: { digest: object, base64: bytes.toString('base64') },
  };
  return { bundle, json: `${JSON.stringify(bundle, null, 2)}\n` };
}

/**
 * Import one bundle after verifying it whole: the envelope, the patch bytes
 * against their own digest (a CAS key IS the hash), the review entry against
 * the state schema, and the evidence chain. Only then, under the state lock:
 * object first, pointer second, state last - a failed save leaves an
 * unreferenced object, never a state that points at a missing one.
 */
export function importReviewBundle(
  projectPath: string,
  json: string,
  store: JsonStateStore = new JsonStateStore(),
  objects: ReviewObjectStore = new FileReviewObjectStore(),
): { reviewId: string; digest: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`bundle is not valid JSON: ${message(error)}; run gentle-mcp import <file>`);
  }
  if (!isRecord(parsed)) throw new Error('bundle must be a JSON object; run gentle-mcp export <review-id> to create one');
  if (parsed.format !== FORMAT) {
    throw new Error(`not a review bundle: expected format ${FORMAT}; run gentle-mcp export <review-id> to create one`);
  }
  if (parsed.version !== VERSION) {
    throw new Error(`unsupported bundle version ${String(parsed.version)}: this build imports version ${VERSION}; run gentle-mcp export <review-id> with a matching build`);
  }
  if (typeof parsed.exportedAt !== 'string') {
    throw new Error('bundle exportedAt must be a string; run gentle-mcp export <review-id> to create one');
  }
  const patch: unknown = parsed.patch;
  if (!isRecord(patch) || typeof patch.digest !== 'string' || !DIGEST.test(patch.digest) || typeof patch.base64 !== 'string') {
    throw new Error('bundle patch must carry a 64-hex digest and base64 bytes; run gentle-mcp export <review-id> to create one');
  }
  const bytes = Buffer.from(patch.base64, 'base64');
  if (sha256(bytes) !== patch.digest) {
    throw new Error(`bundle patch does not match its digest ${patch.digest}: the bytes were altered; run gentle-mcp export <review-id> again in the source project`);
  }

  // Validate the entry through the public state parser on the minimal
  // well-formed state it would live in; project-state internals stay private.
  let review: Review;
  try {
    const minimal = { ...initialState(projectPath, parsed.exportedAt), reviews: [parsed.review] };
    review = parseProjectState(minimal).reviews[0];
  } catch (error) {
    throw new Error(`bundle review is invalid: ${message(error)}; run gentle-mcp export <review-id> again in the source project`);
  }
  if (!verifyReviewEvidence(review)) {
    throw new Error(`bundle review ${review.id} has a broken evidence chain; refusing to import it - run gentle-mcp export <review-id> in the source project`);
  }

  return store.withLock(projectPath, () => {
    const state = store.load(projectPath) ?? initialState(projectPath, parsed.exportedAt as string);
    if (state.reviews.some((existing) => existing.id === review.id)) {
      throw new Error(`review ${review.id} already exists in ${projectPath}; run gentle-mcp doctor to inspect stored reviews`);
    }
    const digest = objects.put(projectPath, bytes);
    objects.putPatch(projectPath, review.diffSha256, digest);
    store.save(projectPath, withReviews(state, [...state.reviews, review]));
    return { reviewId: review.id, digest };
  });
}
