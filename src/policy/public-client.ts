/**
 * The public-client surface: the operations a client that holds no API key
 * may call, and the `POST /user_management/authenticate` grant types it may
 * use. `markPublicClient` writes `x-public-client: true` onto each of them
 * in the pre-IR overlay, so `oagen generate --public-client` keeps exactly
 * this surface and nothing else.
 *
 * The upstream export does not carry the key yet. This overlay only adds the
 * key where it is absent, so once the API exports it the overlay writes
 * nothing new and can be deleted. It fails loudly when the spec no longer
 * declares an allowlisted operation or grant type, so a rename upstream
 * cannot silently shrink the mobile SDKs.
 */
import type { OpenApiDocument } from './types.js';

export const PUBLIC_CLIENT_EXTENSION = 'x-public-client';

/**
 * Operations a public client may call, keyed "METHOD /path".
 *
 * Not `POST /sso/token`: its guard looks up an active API key by
 * `client_secret` before the handler runs, PKCE verifier or not, so a
 * client without a key cannot complete it.
 */
export const publicClientOperations: readonly string[] = [
  'GET /sso/authorize',
  'GET /sso/jwks/{clientId}',
  'GET /sso/logout',
  'GET /sso/profile',
  'GET /user_management/authorize',
  'POST /user_management/authorize/device',
  'GET /user_management/sessions/logout',
];

/**
 * `grant_type` values of `POST /user_management/authenticate` a public client
 * may use: the PKCE code exchange, the refresh exchange and the device code
 * exchange. Every other grant requires `client_secret`.
 */
export const publicClientGrantTypes: readonly string[] = [
  'authorization_code',
  'refresh_token',
  'urn:ietf:params:oauth:grant-type:device_code',
];

type Schema = Record<string, unknown> & {
  oneOf?: Array<Record<string, unknown>>;
  properties?: Record<string, { const?: unknown }>;
};
type Operation = Record<string, unknown> & {
  requestBody?: { content?: Record<string, { schema?: Schema }> };
};

/** Write `x-public-client: true` onto the allowlisted operations and grant variants. */
export function markPublicClient(spec: OpenApiDocument): OpenApiDocument {
  const paths = (spec as { paths?: Record<string, Record<string, Operation>> }).paths;
  if (!paths) return spec;

  for (const key of publicClientOperations) {
    const [method, path] = key.split(' ', 2);
    const operation = paths[path]?.[method.toLowerCase()];
    if (!operation) {
      throw new Error(`public-client allowlist names ${key}, but the spec does not declare it`);
    }
    operation[PUBLIC_CLIENT_EXTENSION] ??= true;
  }

  const authenticate = paths['/user_management/authenticate']?.post;
  const seen = new Set<string>();
  for (const content of Object.values(authenticate?.requestBody?.content ?? {})) {
    for (const variant of content.schema?.oneOf ?? []) {
      const grant = (variant as Schema).properties?.grant_type?.const;
      if (typeof grant === 'string' && publicClientGrantTypes.includes(grant)) {
        variant[PUBLIC_CLIENT_EXTENSION] ??= true;
        seen.add(grant);
      }
    }
  }
  for (const grant of publicClientGrantTypes) {
    if (!seen.has(grant)) {
      throw new Error(
        `public-client allowlist names the ${grant} grant of POST /user_management/authenticate, but the spec does not declare it`,
      );
    }
  }
  return spec;
}
