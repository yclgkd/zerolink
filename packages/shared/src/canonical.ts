import type { HexString } from './types.ts';

/**
 * Produces a deterministic JSON string with recursively sorted object keys.
 * Arrays preserve element order. `undefined` values are omitted.
 * Used to compute intent hashes that both frontend and backend can reproduce.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

/**
 * Computes SHA-256 of the canonical JSON representation of an intent object.
 * Returns the hash as a lowercase hex string.
 *
 * Both frontend (browser WebCrypto) and backend (Cloudflare Workers) call this
 * with the same TypeScript types, ensuring identical hash output.
 */
export async function computeIntentHash(intent: Record<string, unknown>): Promise<HexString> {
  const canonical = canonicalJsonStringify(intent);
  const encoded = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('') as HexString;
}

function sortKeys(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }

  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();

    for (const key of keys) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = sortKeys(v);
      }
    }

    return sorted;
  }

  return value;
}

/**
 * JSON.parse validates the syntax but collapses duplicate names. Scan the original
 * tokens before handing the parsed value to any schema that might strip fields.
 * Callers must enforce the HTTP body size limit before decoding.
 */
export function parseUniqueJson(
  raw: string,
  forbidden: ReadonlySet<string>,
  strictNumbers: boolean,
  creationResponse = false
): unknown {
  const parsed: unknown = JSON.parse(raw);
  // WebAuthn uses the signed COSE identifier -7 for ES256. Allow exactly
  // that token once when the parsed creation options account for it.
  const params = (parsed as { creationOptions?: { pubKeyCredParams?: unknown } } | null)
    ?.creationOptions?.pubKeyCredParams;
  let es256 =
    creationResponse &&
    Array.isArray(params) &&
    params.length === 1 &&
    params[0]?.type === 'public-key' &&
    params[0]?.alg === -7;
  const scopes: Set<string>[] = [];
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"\s*:?|[{}]|-?[0-9][0-9.eE+-]*/gu;
  for (const [token] of raw.matchAll(tokens)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else if (token.endsWith(':')) {
      const key: string = JSON.parse(token.slice(0, -1));
      const scope = scopes.at(-1);
      if (!scope || scope.has(key) || key === '__proto__' || forbidden.has(key))
        throw new Error('Invalid protocol field');
      scope.add(key);
    } else if (token === '-7' && es256) {
      es256 = false;
    } else if (
      strictNumbers &&
      token[0] !== '"' &&
      (!/^(0|[1-9][0-9]*)$/u.test(token) || !Number.isSafeInteger(Number(token)))
    ) {
      throw new Error('Invalid protocol number');
    }
  }
  return parsed;
}
