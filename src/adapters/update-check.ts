import { isValidVersion, type UpdateChannel } from '../domain/update-policy.js';
import type { FetchDistTagVersion } from '../ports/update-checker.js';

export const DEFAULT_PACKAGE_NAME = 'gentle-mcp-server';
export const DEFAULT_REGISTRY_BASE_URL = 'https://registry.npmjs.org';
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/**
 * Validate and normalize a registry base URL. Only `https:` is accepted,
 * except `http:` for a loopback host (localhost / 127.0.0.1 / ::1) so
 * local registry stubs keep working. Refusals name the URL and the rule.
 */
export function validateRegistryBaseUrl(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid registry URL "${value}": expected a parseable https: URL (http: is allowed only for localhost)`);
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) {
    return value.replace(/\/+$/, '');
  }
  throw new Error(
    `refusing registry URL "${value}": protocol must be https: (http: is allowed only for localhost/127.0.0.1/::1)`,
  );
}

export interface RegistryVersionFetcherOptions {
  /** Defaults to the global `fetch`; tests inject a fake. */
  fetchImpl?: typeof fetch;
  /** Abort budget per request; defaults to 10 s. */
  timeoutMs?: number;
  /** Registry root; defaults to https://registry.npmjs.org. */
  registryBaseUrl?: string;
  /** Package whose dist-tags are read; defaults to 'gentle-mcp-server'. */
  packageName?: string;
}

/**
 * The npm-registry adapter behind the update-checker port: GET
 * `<registry>/<package>` and read `dist-tags[<channel>]`. The registry
 * document is the distribution's source of truth, so every failure mode
 * — transport, non-200, timeout, missing tag, unparseable version —
 * throws a plain Error naming the cause; a version string is only
 * returned after passing the domain's validity gate.
 */
export function createRegistryVersionFetcher(options: RegistryVersionFetcherOptions = {}): FetchDistTagVersion {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const registryBaseUrl = validateRegistryBaseUrl(options.registryBaseUrl ?? DEFAULT_REGISTRY_BASE_URL);
  const packageName = options.packageName ?? DEFAULT_PACKAGE_NAME;
  const url = `${registryBaseUrl}/${encodeURIComponent(packageName)}`;

  return async (channel: UpdateChannel): Promise<string> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const timeoutError = () =>
      new Error(
        `update check for ${packageName}@${channel} timed out after ${timeoutMs}ms (registry ${registryBaseUrl}); check your connection and try again`,
      );
    let document: unknown;
    // The timer stays armed until the body is fully read: a registry
    // that sends headers then stalls the body must not hang forever.
    try {
      let response: Response;
      try {
        response = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      } catch (error) {
        if (controller.signal.aborted) throw timeoutError();
        throw new Error(
          `update check for ${packageName}@${channel} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (response.status !== 200) {
        throw new Error(`update check for ${packageName}@${channel} failed: registry returned HTTP ${response.status} (${registryBaseUrl})`);
      }
      try {
        document = await response.json();
      } catch {
        if (controller.signal.aborted) throw timeoutError();
        throw new Error(`update check for ${packageName}@${channel} failed: registry response was not valid JSON`);
      }
    } finally {
      clearTimeout(timer);
    }
    const distTags =
      typeof document === 'object' && document !== null && !Array.isArray(document)
        ? (document as Record<string, unknown>)['dist-tags']
        : undefined;
    const version =
      typeof distTags === 'object' && distTags !== null && !Array.isArray(distTags)
        ? (distTags as Record<string, unknown>)[channel]
        : undefined;
    if (typeof version !== 'string' || version === '') {
      throw new Error(`update check for ${packageName}@${channel} failed: registry response has no "${channel}" dist-tag`);
    }
    if (!isValidVersion(version)) {
      throw new Error(`update check for ${packageName}@${channel} failed: registry dist-tag "${channel}" is "${version}", which is not a valid version`);
    }
    return version;
  };
}
