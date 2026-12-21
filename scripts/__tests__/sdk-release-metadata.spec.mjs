import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildIndexes,
  entriesFromGroups,
  factsFromCompat,
  factsFromDiff,
  factsFromSdkManifest,
  groupFacts,
  publicScopeFromService,
  renderChangelogMarkdown,
  scopesForServices,
  tagDocUrlsFromSpec,
  factsHeldBySdk,
  behaviorChangesHeldBySdk,
} from '../sdk-release-metadata.mjs';

// factsFromDiff only reaches indexes.symbolScopes (scope resolution) for the
// kinds under test; an empty index leaves scope unresolved, which is fine — we
// assert on severity/prefix, not scope.
const EMPTY_INDEXES = { symbolScopes: new Map(), enumWireValues: new Map() };

const fieldAddedReport = (classification) => ({
  changes: [
    {
      kind: 'model-modified',
      name: 'OrganizationMembership',
      classification: 'additive',
      fieldChanges: [{ kind: 'field-added', fieldName: 'roles', classification }],
    },
  ],
});

const addedFact = (report) =>
  factsFromDiff(report, EMPTY_INDEXES).find((f) => f.kind === 'field-added');

// Regression: a new field is a feature, never a fix. The differ sometimes flags
// an added field `breaking` (reads it as a request-shape tightening); the
// backend-only severity cap used to collapse that to `fix`, so the field landed
// under **Fixes** in the changelog even though the release bumped minor.
test('field-added flagged breaking is capped to additive (feat), not fix', () => {
  const fact = addedFact(fieldAddedReport('breaking'));
  assert.equal(fact.severity, 'additive');
  assert.equal(fact.prefix, 'feat');
});

test('field-added with an additive classification stays a feature', () => {
  const fact = addedFact(fieldAddedReport('additive'));
  assert.equal(fact.severity, 'additive');
  assert.equal(fact.prefix, 'feat');
});

// A missing/odd classification would previously fall through severityToPrefix to
// `fix`; an addition is additive regardless.
test('field-added with no classification still resolves to a feature', () => {
  const fact = addedFact(fieldAddedReport(undefined));
  assert.equal(fact.severity, 'additive');
  assert.equal(fact.prefix, 'feat');
});

// The cap must NOT leak to altering/removing changes — those stay a fix when the
// differ flags them breaking (field changes are backend-only, never major).
test('field-removed flagged breaking is still capped to fix', () => {
  const report = {
    changes: [
      {
        kind: 'model-modified',
        name: 'OrganizationMembership',
        classification: 'breaking',
        fieldChanges: [{ kind: 'field-removed', fieldName: 'legacy', classification: 'breaking' }],
      },
    ],
  };
  const fact = factsFromDiff(report, EMPTY_INDEXES).find((f) => f.kind === 'field-removed');
  assert.equal(fact.severity, 'fix');
  assert.equal(fact.prefix, 'fix');
});

// ── behaviorChanges: only a server-default flip is a behavior break ──────────
// `oagen diff` also mirrors deprecation, security and extension changes into
// `behaviorChanges`. This is the entry it emitted when `permissions` was
// deprecated on the agent blueprint models (workos/openapi-spec#281).
const DEPRECATED_FIELD = {
  kind: 'deprecated-changed',
  node: 'field',
  modelName: 'AgentBlueprint',
  fieldName: 'permissions',
  oldDeprecated: false,
  newDeprecated: true,
  classification: 'additive',
};

test('a server-default flip in behaviorChanges is a breaking fact on its service', () => {
  const report = {
    behaviorChanges: [
      {
        kind: 'param-default-changed',
        serviceName: 'Organizations',
        operationName: 'list',
        paramName: 'order',
        paramLocation: 'query',
        oldDefault: 'desc',
        newDefault: null,
        classification: 'breaking',
      },
    ],
  };
  assert.deepEqual(
    factsFromDiff(report, EMPTY_INDEXES).map(({ severity, scope, kind, symbols, detail }) => ({ severity, scope, kind, symbols, detail })),
    [
      {
        severity: 'breaking',
        scope: 'organizations',
        kind: 'param-default-changed',
        symbols: ['Organizations', 'list', 'order'],
        detail: 'Changed server default for parameter `Organizations.list.order`.',
      },
    ],
  );
});

test('a deprecation mirrored into behaviorChanges is not read as a server-default flip', () => {
  assert.deepEqual(factsFromDiff({ behaviorChanges: [DEPRECATED_FIELD] }, EMPTY_INDEXES), []);
});

// The mirrors that sit on an operation carry a serviceName, so they resolved to
// a real scope and surfaced as a breaking "server default" change on it.
test('no other behaviorChanges kind on an operation is read as a server-default flip', () => {
  const onOperation = { node: 'operation', serviceName: 'Organizations', operationName: 'list' };
  const report = {
    behaviorChanges: [
      { kind: 'deprecated-changed', ...onOperation, oldDeprecated: false, newDeprecated: true, classification: 'additive' },
      { kind: 'extensions-changed', ...onOperation, newExtensions: { 'x-internal': true }, classification: 'additive' },
      { kind: 'security-changed', ...onOperation, oldSecurity: [], newSecurity: [{ schemeName: 'bearer', scopes: [] }], classification: 'breaking' },
      { kind: 'security-scheme-changed', schemeName: 'bearer', newScheme: { kind: 'http', scheme: 'bearer' }, classification: 'additive' },
    ],
  };
  assert.deepEqual(factsFromDiff(report, EMPTY_INDEXES), []);
});

// Regression: the deprecation is reported once, from `changes`. Its mirror used
// to add a `feat!(sdk)` entry with no symbols, which --strict-scopes rejects.
test('deprecating a model field yields no entry in the sdk fallback scope', () => {
  const report = {
    changes: [
      {
        kind: 'model-modified',
        name: 'AgentBlueprint',
        fieldChanges: [
          { kind: 'field-deprecated-changed', fieldName: 'permissions', classification: 'additive', oldDeprecated: false, newDeprecated: true },
        ],
        deprecatedChanged: false,
        classification: 'additive',
      },
    ],
    behaviorChanges: [DEPRECATED_FIELD],
  };
  const entries = entriesFromGroups(groupFacts(factsFromDiff(report, EMPTY_INDEXES)), []);
  assert.deepEqual(
    entries.map(({ prefix, scope, symbols }) => ({ prefix, scope, symbols })),
    [{ prefix: 'feat', scope: 'agents', symbols: ['AgentBlueprint', 'permissions'] }],
  );
});

// A scoped batch's changelog must describe only the staged services, even when
// the spec diff carries an unrelated change that drifted in between staging and
// generation (the bug that titled a Pipes batch after an authorization change).
test('scopesForServices maps staged post-mount names to changelog scope keys', () => {
  assert.deepEqual(scopesForServices('Pipes'), new Set(['pipes']));
  // PipesProvider folds into the pipes scope via the override table.
  assert.deepEqual(scopesForServices('Pipes,PipesProvider'), new Set(['pipes']));
  assert.deepEqual(scopesForServices('UserManagement, SSO'), new Set(['user_management', 'sso']));
  // Agents sub-services (post-mount `Agents<Sub>`) collapse onto the single agents scope.
  assert.deepEqual(scopesForServices('AgentsRegistrations,AgentsBlueprintsTokens'), new Set(['agents']));
});

test('organization and user data providers share the Pipes release scope', () => {
  for (const service of ['OrganizationsDataProviders', 'UserManagementDataProviders']) {
    assert.equal(publicScopeFromService(service), 'pipes');
    const facts = factsFromDiff({ changes: [{ kind: 'service-added', name: service }] }, EMPTY_INDEXES);
    assert.equal(facts[0].scope, 'pipes');
    assert.ok(scopesForServices('Pipes').has(facts[0].scope));
  }
});

for (const [name, scope] of [
  ['ConnectedAccount', 'pipes'],
  ['ConnectedAccountInput', 'pipes'],
  ['ConnectedAccountAuthMethod', 'pipes'],
  ['ConnectedAccountConnectionRole', 'pipes'],
  ['GetOrganizationConnectedAccountOptions', 'pipes'],
  ['Connection', 'sso'],
  ['ConnectionType', 'sso'],
  ['ConnectApplication', 'connect'],
  ['ApplicationCredentials', 'connect'],
]) {
  test(`connected-account classification keeps ${name} in ${scope}`, () => {
    const [fact] = factsFromDiff({ changes: [{ kind: 'model-added', name }] }, EMPTY_INDEXES);
    assert.equal(fact.scope, scope);
    const compat = factsFromCompat(compatBreak(`${name}.from_dict`), [], EMPTY_INDEXES);
    assert.equal(compat[0].scope, scope);
  });
}

test('ConnectedAccount model and enum release metadata agree with organization Pipes ownership', () => {
  const indexes = buildIndexes([{
    services: [{
      name: 'OrganizationsDataProviders',
      operations: [{ name: 'getOrganizationConnectedAccount', response: { kind: 'model', name: 'ConnectedAccount' } }],
    }],
    models: [{
      name: 'ConnectedAccount',
      fields: [{ name: 'auth_method', type: { kind: 'enum', name: 'ConnectedAccountAuthMethod' } }],
    }],
    enums: [{ name: 'ConnectedAccountAuthMethod', values: [] }],
  }]);
  const facts = factsFromDiff({ changes: [
    { kind: 'model-added', name: 'ConnectedAccount' },
    { kind: 'enum-added', name: 'ConnectedAccountAuthMethod' },
  ] }, indexes);
  for (const fact of facts) {
    assert.equal(fact.scope, 'pipes');
    assert.equal(fact.scope_source, 'name_and_ir');
    assert.deepEqual(fact.scope_candidates, ['pipes']);
  }
  const entries = entriesFromGroups(groupFacts(facts), []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].scope, 'pipes');
  assert.equal(entries[0].docs_url, 'https://workos.com/docs/reference/pipes');
});

test('connected-account files are attributed to Pipes rather than Connect', () => {
  // Unrelated symbols leave attribution to the file classifier alone.
  const facts = factsFromDiff({ changes: [
    { kind: 'model-added', name: 'DataIntegration' },
    { kind: 'model-added', name: 'ConnectApplication' },
  ] }, EMPTY_INDEXES);
  const pipesFiles = [
    'workos/types/connected_account.py',
    'workos/types/connected_account_auth_method.py',
    'Models/ConnectedAccount.cs',
    'src/pipes/interfaces/get-organization-connected-account-options.interface.ts',
  ];
  const connectFiles = ['src/connect/interfaces/application.interface.ts'];
  const entries = entriesFromGroups(groupFacts(facts), [...pipesFiles, ...connectFiles]);
  assert.deepEqual(entries.find((entry) => entry.scope === 'pipes').file_paths, pipesFiles);
  assert.deepEqual(entries.find((entry) => entry.scope === 'connect').file_paths, connectFiles);
});

test('scopesForServices returns null for an empty/absent selection (full generation keeps every scope)', () => {
  assert.equal(scopesForServices(undefined), null);
  assert.equal(scopesForServices(''), null);
  assert.equal(scopesForServices('true'), null); // parseArgs no-value sentinel
});

test('scope filter keeps only the staged services facts and drops drifted-in ones', () => {
  const report = {
    changes: [
      { kind: 'model-added', name: 'PipesDataIntegration' },
      { kind: 'model-added', name: 'Permission' },
    ],
  };
  const facts = factsFromDiff(report, EMPTY_INDEXES);
  assert.deepEqual(
    facts.map((f) => f.scope).sort(),
    ['authorization', 'pipes'],
  );
  const allowed = scopesForServices('Pipes');
  const scoped = facts.filter((fact) => allowed.has(fact.scope));
  assert.deepEqual(
    scoped.map((f) => f.scope),
    ['pipes'],
  );
});

// Regression: when several entries share a scope (e.g. multiple spec commits
// each touching Pipes or Webhooks), the changelog must collapse them under a
// single `* **[scope]**:` heading rather than repeating the heading per entry.
test('renderChangelogMarkdown merges same-scope entries under one heading', () => {
  const entries = [
    {
      prefix: 'feat',
      scope: 'webhooks',
      docs_url: 'https://workos.com/docs/reference/webhooks',
      summary: 'Add webhook API surface',
      description: '- Added `agent.registration.revoked` to `CreateWebhookEndpointEvents`.',
    },
    {
      prefix: 'feat',
      scope: 'webhooks',
      docs_url: 'https://workos.com/docs/reference/webhooks',
      summary: 'Add webhook API surface',
      description: '- Added `agent.registration.deleted` to `CreateWebhookEndpointEvents`.',
    },
  ];
  const markdown = renderChangelogMarkdown(entries, {});
  const headingCount = markdown.split('\n').filter((line) => line.includes('**[webhooks]')).length;
  assert.equal(headingCount, 1, 'renders a single webhooks heading');
  assert.equal(
    markdown,
    [
      '  **Features**',
      '  * **[webhooks](https://workos.com/docs/reference/webhooks)**:',
      '    * Added `agent.registration.revoked` to `CreateWebhookEndpointEvents`',
      '    * Added `agent.registration.deleted` to `CreateWebhookEndpointEvents`',
      '',
    ].join('\n'),
  );
});

// De-dupe within a merged scope so an identical change staged by two commits is
// listed once, not twice under the single heading.
test('renderChangelogMarkdown de-dupes identical detail lines within a scope', () => {
  const line = '- Added `agent.registration.revoked` to `CreateWebhookEndpointEvents`.';
  const entries = [
    { prefix: 'feat', scope: 'webhooks', docs_url: 'https://x', summary: 'a', description: line },
    { prefix: 'feat', scope: 'webhooks', docs_url: 'https://x', summary: 'b', description: line },
  ];
  const markdown = renderChangelogMarkdown(entries, {});
  const detailCount = markdown
    .split('\n')
    .filter((l) => l.includes('agent.registration.revoked')).length;
  assert.equal(detailCount, 1);
});

// Distinct scopes still each get their own heading, in first-seen order.
test('renderChangelogMarkdown keeps distinct scopes as separate headings', () => {
  const entries = [
    { prefix: 'feat', scope: 'pipes', docs_url: 'https://p', summary: 'p', description: '- Added `x`.' },
    { prefix: 'feat', scope: 'sso', docs_url: 'https://s', summary: 's', description: '- Added `y`.' },
  ];
  const markdown = renderChangelogMarkdown(entries, {});
  assert.ok(markdown.includes('**[pipes](https://p)**:'));
  assert.ok(markdown.includes('**[sso](https://s)**:'));
  assert.ok(markdown.indexOf('[pipes]') < markdown.indexOf('[sso]'));
});

// Regression: a compat surface change must resolve to a real scope with a
// docs_url, never the `sdk` fallback (which hard-fails --strict-scopes in CI).
// factsFromCompat distrusts a service scope that is merely `toSnakeCase(root)`
// and defers to scopeFromName; every root below reached CI as `sdk` because
// scopeFromName had no rule for it. These map one-per-scope (the per-scope
// dedup keeps a single breaking fact each) so all four resolve in one pass.
const compatSurfaceScopeCases = [
  { symbol: 'AdminPortal.generate_link', scope: 'admin_portal' },
  { symbol: 'Authorization.assign_role', scope: 'authorization' },
  { symbol: 'Agents.create_validate', scope: 'agents' },
  { symbol: 'ClientApi.create_token', scope: 'client' },
  { symbol: 'CreateApplicationSecret.from_dict', scope: 'connect' },
  // PR #118 regression set: event-payload-only waitlist types and the
  // synthetic authentication-method enum literal have no IR service to
  // resolve through, so the name rules must carry them.
  { symbol: 'WaitlistUserState', scope: 'user_management' },
  { symbol: 'WaitlistUserStateLiteral', scope: 'user_management' },
  { symbol: 'AuthenticateResponseAuthenticationMethodLiteral.DiscordOAuth', scope: 'user_management' },
  { symbol: 'AuthenticationMethod', scope: 'user_management' },
  // PR #137 regression: the synthetic `*Params` type for
  // `PUT /organizations/{id}/audit_logs_retention` carries the audit-logs
  // surface mid-name, so the `AuditLog` rule cannot be anchored.
  { symbol: 'UpdateOrganizationAuditLogsRetentionParams.new', scope: 'audit_logs' },
  // PR #159 regression: resource-export enums are event-payload-only
  // (`resource_export.*` events), so only the name rule can place them.
  { symbol: 'ResourceExportCompletedDataResourceType', scope: 'events' },
  // PR #266 regression: the inline `data.error` objects on the
  // `authentication.*_failed` / `authentication.sso_timed_out` event payloads
  // get emitter-synthesized names that never appear in the spec, so no IR
  // service owns them. `^Authenticate` does not match this spelling, and the
  // MFA / SSO / MagicAuth rules are anchored, so every one of them fell to
  // `sdk` the first time a field (`radar_detection_id`) was added to them.
  { symbol: 'AuthenticationEmailVerificationFailedDataError', scope: 'user_management' },
  { symbol: 'AuthenticationMfaFailedDataError', scope: 'user_management' },
  { symbol: 'AuthenticationSSOTimedOutDataError', scope: 'user_management' },
];

for (const { symbol, scope } of compatSurfaceScopeCases) {
  test(`factsFromCompat resolves ${symbol} to ${scope}, not sdk`, () => {
    const compatReport = {
      changes: [
        {
          severity: 'breaking',
          category: 'parameter_type_narrowed',
          symbol,
          message: `Parameter type changed for "x" on "${symbol}"`,
        },
      ],
    };
    const facts = factsFromCompat(compatReport, [], EMPTY_INDEXES);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].scope, scope);
    assert.notEqual(facts[0].scope, 'sdk');
  });
}

// Spec update #328 regression: the merged multi-language compat report that
// validate-sdks.yml scope-checks carries client-class accessor symbols as
// `WorkOS.<accessor>` (Go, PHP, Ruby, .NET) or `WorkOSClient.<accessor>`
// (Python, Kotlin, Rust), and oagen 0.41.0 keeps the `API` acronym whole.
// Every one of them reached CI as `sdk`.
const clientAccessorScopeCases = [
  { symbol: 'WorkOS.protectedResources', scope: 'protected_resources' },
  { symbol: 'WorkOSClient.protected_resources', scope: 'protected_resources' },
  { symbol: 'WorkOS.pipesProvider', scope: 'pipes' },
  { symbol: 'WorkOSClient.pipes_provider', scope: 'pipes' },
  { symbol: 'AsyncWorkOSClient.pipes_provider', scope: 'pipes' },
  { symbol: 'WorkOS.userManagement', scope: 'user_management' },
  // A member that names no service keeps the client scope.
  { symbol: 'Client.create_token', scope: 'client' },
  { symbol: 'APIKeyCreatedDataOwner.organization_id', scope: 'api_keys' },
  { symbol: 'OrganizationAPIKey.name', scope: 'api_keys' },
  { symbol: 'MFAChallengeErrorBody.code', scope: 'multi_factor_auth' },
];

for (const { symbol, scope } of clientAccessorScopeCases) {
  test(`factsFromCompat resolves ${symbol} to ${scope}, not sdk`, () => {
    const facts = factsFromCompat(compatBreak(symbol), [], EMPTY_INDEXES);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].scope, scope);
  });
}

test('publicScopeFromService maps the API-key services in both acronym spellings', () => {
  assert.equal(publicScopeFromService('ApiKeys'), 'api_keys');
  assert.equal(publicScopeFromService('APIKeys'), 'api_keys');
  assert.equal(publicScopeFromService('OrganizationsAPIKeys'), 'api_keys');
});

// --- IR-backed compat scope resolution (PR #111 regression set) ---
// The emitters synthesize per-operation parameter models the IR never names
// (`SSO.token` + query params → `TokenQuery`), and generated model names like
// `CreatePasswordResetToken` dodge every name rule. Both must resolve through
// the IR instead of hard-failing --strict-scopes as the `sdk` fallback.

const compatBreak = (symbol) => ({
  changes: [{ severity: 'breaking', category: 'symbol_removed', symbol, message: `Symbol "${symbol}" was removed` }],
});

const IR_FIXTURE = {
  models: [{ name: 'CreatePasswordResetToken', fields: [] }, { name: 'TokenBody', fields: [] }],
  enums: [],
  services: [
    {
      name: 'SSO',
      operations: [
        {
          // Query params but no IR-named body: the emitters synthesize
          // `TokenQuery`/`TokenBody`/... from the operation name.
          name: 'token',
          queryParams: [{ name: 'code', type: { kind: 'primitive', name: 'string' } }],
        },
      ],
    },
    {
      name: 'UserManagementUsers',
      operations: [{ name: 'createPasswordResetToken', response: { kind: 'model', name: 'CreatePasswordResetToken' } }],
    },
    {
      name: 'Pipes',
      operations: [{ name: 'vendCredentials', requestBody: { kind: 'model', name: 'TokenBody' } }],
    },
  ],
};

test('factsFromCompat resolves a synthesized param model (TokenQuery) to its operation service via IR', () => {
  const indexes = buildIndexes([IR_FIXTURE, null]);
  const facts = factsFromCompat(compatBreak('TokenQuery'), [], indexes);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, 'sso');
  assert.equal(facts[0].scope_source, 'compat_ir');
});

test('factsFromCompat resolves a generated model with no name rule (CreatePasswordResetToken) via IR', () => {
  const indexes = buildIndexes([IR_FIXTURE, null]);
  const facts = factsFromCompat(compatBreak('CreatePasswordResetToken'), [], indexes);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, 'user_management');
  assert.equal(facts[0].scope_source, 'compat_ir');
});

// --- Policy-resolved operation names (openapi-spec PR #253 regression) ---
// oagen's resolution policy renames operations (`Events.list` → `list_events`)
// and remounts some onto other services, and the emitters derive their
// per-operation param types from THOSE names (`ListEventsParams`), not from the
// raw operationId-derived `list` the parse-only IR carries. `oagen resolve
// --format json` (--resolved-ops) supplies the mapping, joined to the IR by
// method + path.

const RESOLVED_OPS_FIXTURE = [
  { service: 'Events', mountOn: 'Events', method: 'GET', path: '/events', derivedName: 'list_events' },
  // Remounted: the raw IR service is Organizations, the SDK surface is Groups.
  {
    service: 'Organizations',
    mountOn: 'Groups',
    method: 'GET',
    path: '/organizations/{id}/members',
    derivedName: 'list_members',
  },
];

const POLICY_IR_FIXTURE = {
  models: [],
  enums: [],
  services: [
    {
      name: 'Events',
      operations: [
        {
          name: 'list',
          httpMethod: 'get',
          path: '/events',
          queryParams: [{ name: 'after', type: { kind: 'primitive', name: 'string' } }],
        },
      ],
    },
    {
      name: 'Organizations',
      operations: [
        {
          name: 'listMembers',
          httpMethod: 'get',
          path: '/organizations/{id}/members',
          pathParams: [{ name: 'id', type: { kind: 'primitive', name: 'string' } }],
        },
      ],
    },
  ],
};

test('factsFromCompat resolves a param type named from the policy-resolved operation (ListEventsParams) via --resolved-ops', () => {
  const indexes = buildIndexes([POLICY_IR_FIXTURE, null], { resolvedOperations: RESOLVED_OPS_FIXTURE });
  const facts = factsFromCompat(compatBreak('ListEventsParams.before'), [], indexes);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, 'events');
  assert.equal(facts[0].scope_source, 'compat_ir');
});

test('factsFromCompat still falls back to sdk for a policy-named param type without --resolved-ops', () => {
  // Documents the gap --resolved-ops closes: the parse-only IR names the
  // operation `list`, so only `ListParams`/`ListQuery`/... are derivable.
  const indexes = buildIndexes([POLICY_IR_FIXTURE, null]);
  const facts = factsFromCompat(compatBreak('ListEventsParams.before'), [], indexes);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, 'sdk');
  assert.equal(facts[0].scope_source, 'compat_unresolved');
});

test('policy-resolved synthetics take the post-mount service scope without making the raw-named twin ambiguous', () => {
  const indexes = buildIndexes([POLICY_IR_FIXTURE, null], { resolvedOperations: RESOLVED_OPS_FIXTURE });
  // Raw `listMembers` and resolved `list_members` share the base `ListMembers`;
  // both register under the post-mount scope, so the symbol resolves cleanly
  // to groups rather than splitting into an organizations/groups tie.
  const facts = factsFromCompat(compatBreak('ListMembersParams.limit'), [], indexes);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, 'groups');
  assert.equal(facts[0].scope_source, 'compat_ir');
  assert.deepEqual(facts[0].scope_candidates, ['groups']);
});

// A real IR model must win over a synthesized twin: `TokenBody` is a pipes
// request body, and SSO's `token` operation synthesizing `TokenBody` must not
// make it ambiguous.
test('factsFromCompat prefers real IR ownership over a synthesized name collision', () => {
  const indexes = buildIndexes([IR_FIXTURE, null]);
  const facts = factsFromCompat(compatBreak('TokenBody'), [], indexes);
  assert.equal(facts[0].scope, 'pipes');
  assert.equal(facts[0].scope_source, 'compat_ir');
  assert.deepEqual(facts[0].scope_candidates, ['pipes']);
});

// `getProfileAndToken` is oagen's internal rename of `SSO.token`; its derived
// param types have no IR counterpart, so the name rule must catch them.
test('factsFromCompat resolves GetProfileAndTokenParams to sso via the ProfileAndToken name rule', () => {
  const facts = factsFromCompat(compatBreak('GetProfileAndTokenParams.code'), [], EMPTY_INDEXES);
  assert.equal(facts[0].scope, 'sso');
});

// Unresolved symbols are exempt from the per-scope dedup so --strict-scopes
// names every unmapped symbol in one run (no whack-a-mole), while the same
// root reported by several languages still collapses to one fact.
test('factsFromCompat keeps one fact per unresolved root instead of one per scope', () => {
  const report = {
    changes: [
      { severity: 'breaking', category: 'symbol_removed', symbol: 'MysteryOne', message: 'Symbol "MysteryOne" was removed' },
      { severity: 'breaking', category: 'symbol_removed', symbol: 'MysteryOne', message: 'Symbol "MysteryOne" was removed' },
      { severity: 'breaking', category: 'symbol_removed', symbol: 'MysteryTwo', message: 'Symbol "MysteryTwo" was removed' },
    ],
  };
  const facts = factsFromCompat(report, [], EMPTY_INDEXES);
  const sdkFacts = facts.filter((fact) => fact.scope === 'sdk');
  assert.equal(sdkFacts.length, 2);
  assert.deepEqual(sdkFacts.map((fact) => fact.symbols[0]).sort(), ['MysteryOne', 'MysteryTwo']);
});

// Resolved scopes keep every distinct breaking change; grouping merges them
// under one entry per scope with a bullet each.
test('factsFromCompat keeps every distinct breaking change and groups them under one scope entry', () => {
  const report = {
    changes: [
      { severity: 'breaking', category: 'parameter_type_narrowed', symbol: 'SSO.getProfileAndToken', message: 'x' },
      { severity: 'breaking', category: 'symbol_removed', symbol: 'SSOTokenResponse', message: 'y' },
    ],
  };
  const facts = factsFromCompat(report, [], EMPTY_INDEXES);
  assert.equal(facts.filter((fact) => fact.scope === 'sso').length, 2);
  const entries = entriesFromGroups(groupFacts(facts), []).filter((entry) => entry.scope === 'sso');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].prefix, 'feat!');
  assert.equal(entries[0].description.split('\n').length, 2);
});

// --- Direction-aware compat severity (PR #139 regression set) ---
// Policy: breaking means a change to how a function is called — its name,
// parameter names, or argument arrangement. The compat tool's severity is
// direction-blind, so a *widened* parameter type arrives flagged `breaking`
// even though every existing call still compiles. Passing those through forced
// spurious major bumps across all eight SDKs (batch fcf9458a: 3 of Python's 4
// breaking entries were widenings or a surviving alias).

const paramTypeChange = (oldType, newType) => ({
  changes: [
    {
      severity: 'breaking',
      category: 'parameter_type_narrowed',
      symbol: 'SSO.get_profile_and_token',
      old: { parameter: 'code', type: oldType },
      new: { parameter: 'code', type: newType },
      message: 'Parameter type changed for "code" on "SSO.get_profile_and_token"',
    },
  ],
});

const widenings = [
  ['str', 'str | None'], // Python: required -> optional
  ['List<String>', 'List<String>?'], // Kotlin/Swift/C# nullable suffix
  ['string', '?string'], // PHP nullable prefix
  ['A | B', 'A | B | C'], // request union gained a variant
  ['Optional[str]', 'str | None'], // same type, different spelling
];

for (const [oldType, newType] of widenings) {
  test(`factsFromCompat treats widened parameter "${oldType}" -> "${newType}" as non-breaking`, () => {
    assert.equal(factsFromCompat(paramTypeChange(oldType, newType), [], EMPTY_INDEXES).length, 0);
  });
}

// The mirror image must survive: dropping a member callers could already pass
// is a genuine break, and so is swapping the type outright.
const narrowings = [
  ['str | None', 'str'],
  ['A | B | C', 'A | B'],
  ['UpdateAuditLogsRetention', 'UpdateOrganizationAuditLogsRetentionParamsBody'],
];

for (const [oldType, newType] of narrowings) {
  test(`factsFromCompat keeps narrowed parameter "${oldType}" -> "${newType}" breaking`, () => {
    assert.equal(factsFromCompat(paramTypeChange(oldType, newType), [], EMPTY_INDEXES).length, 1);
  });
}

// --- Defaulting reorders (workos-ios #26 regression set) ---
// The spec made `session_settings` optional on the create-blueprint request.
// Swift sorts defaulted parameters last, so `sessionSettings` slid to the end
// and the other three shifted forward — four order-sensitive position changes,
// all flagged breaking, from one required -> optional flip. iOS was the only SDK
// of the nine in that batch to open a `feat(agents)!` PR.
const sessionSettingsWidened = {
  severity: 'breaking',
  category: 'parameter_type_narrowed',
  symbol: 'Agents.createBlueprint',
  old: { parameter: 'sessionSettings', type: 'AgentBlueprintsCreateRequestSessionSetting' },
  new: { parameter: 'sessionSettings', type: 'AgentBlueprintsCreateRequestSessionSetting?' },
  message: 'Parameter type changed for "sessionSettings" on "Agents.createBlueprint"',
};

const positionChange = (parameter, from, to, category = 'parameter_position_changed_order_sensitive') => ({
  severity: 'breaking',
  category,
  symbol: 'Agents.createBlueprint',
  old: { parameter, position: String(from) },
  new: { parameter, position: String(to) },
  message: `Parameter "${parameter}" moved from position ${from} to ${to} on "Agents.createBlueprint"`,
});

const defaultingRotation = [
  positionChange('sessionSettings', 1, 4),
  positionChange('description', 2, 1),
  positionChange('permissions', 3, 2),
  positionChange('invocableBy', 4, 3),
];

test('factsFromCompat treats a required -> optional reorder as non-breaking', () => {
  const report = { changes: [sessionSettingsWidened, ...defaultingRotation] };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 0);
});

test('factsFromCompat forgives the same rotation on a constructor', () => {
  const report = {
    changes: [
      { ...sessionSettingsWidened, symbol: 'AgentBlueprintsCreateRequest.init' },
      ...defaultingRotation.map((change) => ({
        ...change,
        symbol: 'AgentBlueprintsCreateRequest.init',
        category: 'constructor_position_changed_order_sensitive',
      })),
    ],
  };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 0);
});

// The controls: without a widening to explain it, a reorder is a real call-shape
// change, and one unexplained move means the rotation model does not describe
// this signature — every move on the symbol stays breaking, so the fact count
// must equal the move count (a partial drop would read as a pass otherwise).
test('factsFromCompat keeps an unexplained reorder breaking', () => {
  const report = { changes: [positionChange('description', 2, 1), positionChange('permissions', 1, 2)] };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 2);
});

test('factsFromCompat keeps a rotation breaking when one move does not fit', () => {
  const report = {
    changes: [sessionSettingsWidened, ...defaultingRotation, positionChange('name', 0, 2)],
  };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 5);
});

// A parameter rename IS the call shape changing — the one genuine break in
// batch fcf9458a, and the control that proves the widening check is not a
// blanket suppression of the whole category.
test('factsFromCompat keeps a renamed parameter breaking', () => {
  const report = {
    changes: [
      {
        severity: 'breaking',
        category: 'parameter_renamed',
        symbol: 'AuditLogs.update_organization_audit_logs_retention',
        old: { parameter: 'retention_period_in_days' },
        new: { parameter: 'retention' },
        message: 'Parameter "retention_period_in_days" renamed to "retention"',
      },
    ],
  };
  const facts = factsFromCompat(report, [], EMPTY_INDEXES);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].scope, 'audit_logs');
});

// `ValidateApiKey` was deduplicated into a structurally identical type, and the
// Python/Ruby emitters kept the old name working (`ValidateApiKey =
// CreateSAMLIdpSigningCertificate`). The compat tool reports it as removed but
// says otherwise in `remediation`; trust the remediation.
test('factsFromCompat treats a superset-rename removal as non-breaking', () => {
  const report = {
    changes: [
      {
        severity: 'breaking',
        category: 'symbol_removed',
        symbol: 'ValidateApiKey',
        message: 'Symbol "ValidateApiKey" was removed',
        remediation:
          'Type "ValidateApiKey" appears to have been renamed to "CreateSAMLIdpSigningCertificate" — the new type has every field of the old (a non-strict superset).',
      },
    ],
  };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 0);
});

// Without that remediation the removal stands — the guard must not swallow a
// type that really did disappear.
test('factsFromCompat keeps a plain symbol removal breaking', () => {
  assert.equal(factsFromCompat(compatBreak('ValidateApiKey'), [], EMPTY_INDEXES).length, 1);
});

// Emitters decorate inline enums as `<Model><Field>Literal`, which the IR never
// names, so a dropped enum member looked like an unknown owner and fell through
// to the conservative breaking branch. An enum member is not call shape.
test('factsFromCompat resolves a decorated Literal enum owner and drops the member removal', () => {
  const indexes = buildIndexes([{ models: [], enums: [{ name: 'ConnectionType', values: [] }], services: [] }, null]);
  const report = {
    changes: [
      {
        severity: 'breaking',
        category: 'symbol_removed',
        symbol: 'ConnectionTypeLiteral.DiscordOAuth',
        message: 'Symbol "ConnectionTypeLiteral.DiscordOAuth" was removed',
      },
    ],
  };
  assert.equal(factsFromCompat(report, [], indexes).length, 0);
});

// --- Insertion shifts (workos-ios #28 regression set) ---
// The spec added an optional `connected_account_id` to five Pipes operations.
// Swift inserts the new defaulted parameter ahead of `requestOptions`, so
// `requestOptions` slid from position 3 to 4 on each — five order-sensitive
// position changes flagged breaking, although every existing call still
// compiles (a defaulted argument may be omitted and the rest keep their order).
// iOS was again the only SDK of eight to open a `feat(pipes)!` PR.
const PIPES_METHOD = 'Pipes.createDataIntegrationCredential';

const insertionMove = (parameter, from, to, symbol = PIPES_METHOD, category = 'parameter_position_changed_order_sensitive') => ({
  severity: 'breaking',
  category,
  symbol,
  old: { parameter, position: String(from) },
  new: { parameter, position: String(to) },
  message: `Parameter "${parameter}" moved from position ${from} to ${to} on "${symbol}"`,
});

const insertion = (parameter, position, symbol = PIPES_METHOD) => ({
  severity: 'soft-risk',
  category: 'parameter_added_non_terminal_optional',
  symbol,
  old: { parameter: '(absent)' },
  new: position === undefined ? { parameter } : { parameter, position: String(position) },
  message: `Optional parameter "${parameter}" added to "${symbol}"`,
});

const terminalInsertion = (parameter, position, symbol = PIPES_METHOD) => ({
  ...insertion(parameter, position, symbol),
  severity: 'additive',
  category: 'parameter_added_optional_terminal',
});

test('factsFromCompat treats a shift caused by an inserted optional parameter as non-breaking', () => {
  const report = { changes: [insertion('connectedAccountId', 3), insertionMove('requestOptions', 3, 4)] };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 0);
});

test('factsFromCompat forgives several insertions displacing several parameters', () => {
  // [slug, userId, requestOptions] -> [slug, x, userId, y, requestOptions]
  const report = {
    changes: [insertion('x', 1), insertion('y', 3), insertionMove('userId', 1, 2), insertionMove('requestOptions', 2, 4)],
  };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 0);
});

test('factsFromCompat forgives insertion shifts on a constructor', () => {
  const symbol = 'DataIntegrationsVendCredentialsRequest.init';
  const report = {
    changes: [
      insertion('connectedAccountId', 2, symbol),
      insertionMove('requestOptions', 2, 3, symbol, 'constructor_position_changed_order_sensitive'),
    ],
  };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 0);
});

// The controls. An insertion reported without a position (oagen <= 0.30.0)
// cannot be placed, so the shift stays breaking rather than being guessed at.
test('factsFromCompat keeps a shift breaking when the insertion carries no position', () => {
  const report = { changes: [insertion('connectedAccountId'), insertionMove('requestOptions', 3, 4)] };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 1);
});

// A parameter hopping over an unmoved neighbor while an insertion pads the
// distance: [a, b] -> [x, b, a, y, z]. Counting insertions alone (two
// non-terminal ones, `a` moved by two) would forgive it; the arithmetic sees
// only one insertion ahead of `a`'s new slot and keeps the real reorder.
test('factsFromCompat keeps a reorder breaking when an insertion pads a hop', () => {
  const report = {
    changes: [insertion('x', 0), insertion('y', 3), terminalInsertion('z', 4), insertionMove('a', 0, 2)],
  };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 1);
});

test('factsFromCompat keeps a swap breaking even when an insertion accompanies it', () => {
  // [a, b, requestOptions] -> [x, b, a, requestOptions]
  const report = { changes: [insertion('x', 0), insertionMove('a', 0, 2), insertionMove('requestOptions', 2, 3)] };
  assert.equal(factsFromCompat(report, [], EMPTY_INDEXES).length, 2);
});

// Exhaustive check of the arithmetic against oagen's own report shape: for
// every arrangement of up to four existing and two inserted parameters, the
// shifts are forgiven exactly when the existing parameters kept their relative
// order. oagen marks an added parameter terminal only when it is the very last
// one, so an insertion followed only by other insertions still reports as
// non-terminal — which is why counting them could never be enough.
test('factsFromCompat forgives insertion shifts exactly when existing parameter order is preserved', () => {
  const permutations = (items) =>
    items.length <= 1
      ? [items]
      : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
  let forgiven = 0;
  let kept = 0;
  for (let existing = 1; existing <= 4; existing += 1) {
    for (let added = 1; added <= 2; added += 1) {
      const old = Array.from({ length: existing }, (_, i) => `p${i}`);
      const fresh = Array.from({ length: added }, (_, i) => `q${i}`);
      for (const arrangement of permutations([...old, ...fresh])) {
        const changes = [];
        for (const [position, name] of arrangement.entries()) {
          if (fresh.includes(name)) {
            const terminal = position === arrangement.length - 1;
            changes.push(terminal ? terminalInsertion(name, position) : insertion(name, position));
          } else if (old.indexOf(name) !== position) {
            changes.push(insertionMove(name, old.indexOf(name), position));
          }
        }
        if (!changes.some((change) => change.severity === 'breaking')) continue;
        const orderPreserved = arrangement.filter((name) => old.includes(name)).every((name, i) => name === old[i]);
        const breaking = factsFromCompat({ changes }, [], EMPTY_INDEXES).length;
        assert.equal(breaking === 0, orderPreserved, `[${old}] -> [${arrangement}]`);
        if (orderPreserved) forgiven += 1;
        else kept += 1;
      }
    }
  }
  assert.ok(forgiven > 0 && kept > 0, `forgiven=${forgiven} kept=${kept}`);
});

// --- One fact per breaking change (workos-ios #28 regression set) ---
// The compat report for batch 8ad8e447 carried ten order-sensitive position
// changes across seven Pipes methods. The one-fact-per-scope dedup kept the first
// — a `requestOptions` shift that was not a source break — and the PR never
// mentioned `updateDataIntegrationApiKey` or
// `updateDataIntegrationClientCredentials`, the two methods whose arguments
// really were reordered. The reviewer saw noise, stripped the `!`, and merged.
const batchMove = (symbol, parameter, from, to) => ({
  severity: 'breaking',
  category: 'parameter_position_changed_order_sensitive',
  symbol,
  old: { parameter, position: String(from) },
  new: { parameter, position: String(to) },
  message: `Parameter "${parameter}" moved from position ${from} to ${to} on "${symbol}"`,
});

const batch8ad8e447 = [
  batchMove('Pipes.createDataIntegrationCredential', 'requestOptions', 3, 4),
  batchMove('Pipes.deleteUserConnectedAccount', 'requestOptions', 3, 4),
  batchMove('Pipes.getAccessToken', 'requestOptions', 3, 4),
  batchMove('Pipes.getUserConnectedAccount', 'requestOptions', 3, 4),
  batchMove('Pipes.updateDataIntegrationApiKey', 'secret', 2, 3),
  batchMove('Pipes.updateDataIntegrationApiKey', 'organizationId', 3, 2),
  batchMove('Pipes.updateDataIntegrationClientCredentials', 'clientId', 2, 3),
  batchMove('Pipes.updateDataIntegrationClientCredentials', 'clientSecret', 3, 4),
  batchMove('Pipes.updateDataIntegrationClientCredentials', 'organizationId', 4, 2),
  batchMove('Pipes.updateUserConnectedAccount', 'requestOptions', 8, 9),
];

test('factsFromCompat names every reordered method, not just the first', () => {
  const facts = factsFromCompat({ changes: batch8ad8e447 }, [], EMPTY_INDEXES);
  assert.equal(facts.length, 10);
  const entries = entriesFromGroups(groupFacts(facts), []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].scope, 'pipes');
  assert.equal(entries[0].prefix, 'feat!');
  assert.equal(entries[0].symbols.length, 7);
  assert.match(entries[0].description, /"organizationId" moved from position 3 to 2 on "Pipes.updateDataIntegrationApiKey"/);
  assert.match(entries[0].description, /"organizationId" moved from position 4 to 2 on "Pipes.updateDataIntegrationClientCredentials"/);
  assert.equal(entries[0].description.split('\n').length, 10);
});

// A breaking spec-diff fact for the same scope used to suppress every compat
// fact in it. Both now reach the group.
test('factsFromCompat keeps compat breaks when the spec diff already broke the scope', () => {
  const existing = [{ severity: 'breaking', scope: 'pipes', kind: 'operation-removed', symbols: [], detail: 'Removed x.' }];
  const facts = factsFromCompat({ changes: [batch8ad8e447[4]] }, existing, EMPTY_INDEXES);
  assert.equal(facts.length, 1);
});

// The mirrors that are still folded: Python's Async* client re-reports every
// sync change under a decorated symbol, including inside old/new for removals.
test('factsFromCompat folds the Async mirror of a change into its sync counterpart', () => {
  const report = {
    changes: [
      batchMove('AsyncPipes.getAccessToken', 'requestOptions', 3, 4),
      batchMove('Pipes.getAccessToken', 'requestOptions', 3, 4),
      {
        severity: 'breaking',
        category: 'symbol_removed',
        symbol: 'AsyncPipes.legacy',
        old: { symbol: 'AsyncPipes.legacy' },
        new: { symbol: '(removed)' },
        message: 'Symbol "AsyncPipes.legacy" was removed',
      },
      {
        severity: 'breaking',
        category: 'symbol_removed',
        symbol: 'Pipes.legacy',
        old: { symbol: 'Pipes.legacy' },
        new: { symbol: '(removed)' },
        message: 'Symbol "Pipes.legacy" was removed',
      },
    ],
  };
  const facts = factsFromCompat(report, [], EMPTY_INDEXES);
  assert.deepEqual(
    facts.map((fact) => fact.symbols[0]).sort(),
    ['Pipes.getAccessToken', 'Pipes.legacy'],
  );
});

// A rename reported by both Python clients folds to the sync one: the Async*
// prefix decorates both ends of the rename, not just the change's symbol.
test('factsFromCompat folds the Async mirror of a rename into its sync counterpart', () => {
  const removed = (symbol) => ({ severity: 'breaking', category: 'symbol_removed', symbol, message: `Symbol "${symbol}" was removed` });
  const added = (symbol) => ({ severity: 'additive', category: 'symbol_added', symbol, message: `Symbol "${symbol}" was added` });
  const report = {
    changes: [
      removed('AsyncPipes.getToken'),
      added('AsyncPipes.getAccessToken'),
      removed('Pipes.getToken'),
      added('Pipes.getAccessToken'),
    ],
  };
  const facts = factsFromCompat(report, [], EMPTY_INDEXES);
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0].symbols, ['Pipes.getToken', 'Pipes.getAccessToken']);
});

// Kotlin's *Suspend variant pairs with its base method as one rename.
test('factsFromCompat records a rename once across its Suspend variant', () => {
  const report = {
    changes: [
      { severity: 'breaking', category: 'symbol_removed', symbol: 'Pipes.getToken', message: 'Symbol "Pipes.getToken" was removed' },
      { severity: 'breaking', category: 'symbol_removed', symbol: 'Pipes.getTokenSuspend', message: 'Symbol "Pipes.getTokenSuspend" was removed' },
      { severity: 'additive', category: 'symbol_added', symbol: 'Pipes.getAccessToken', message: 'Symbol "Pipes.getAccessToken" was added' },
      { severity: 'additive', category: 'symbol_added', symbol: 'Pipes.getAccessTokenSuspend', message: 'Symbol "Pipes.getAccessTokenSuspend" was added' },
    ],
  };
  const facts = factsFromCompat(report, [], EMPTY_INDEXES);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].kind, 'sdk-surface-renamed');
  assert.deepEqual(facts[0].symbols, ['Pipes.getToken', 'Pipes.getAccessToken']);
});

// Regression: discriminated-union variants live only in the discriminator
// mapping, not in any field, so variant models the emitters name from the
// discriminator value (`BotDetection`, `SignUp`) had no IR owner and fell to
// the `sdk` fallback, failing --strict-scopes on the Radar evidence spec sync.
test('buildIndexes gives discriminator-mapped variant models their operation scope', () => {
  const indexes = buildIndexes([
    {
      models: [
        { name: 'RadarDetection', fields: [{ name: 'evidence', type: { kind: 'model', name: 'RadarDetectionEvidence' } }] },
        { name: 'RadarDetectionEvidence', fields: [], discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection' } } },
        { name: 'BotDetection', fields: [{ name: 'details', type: { kind: 'model', name: 'RadarDetectionRestrictionDetails' } }] },
        { name: 'RadarDetectionRestrictionDetails', fields: [], discriminator: { property: 'type', mapping: { sign_up: 'SignUp' } } },
        { name: 'SignUp', fields: [{ name: 'trigger', type: { kind: 'enum', name: 'SmsSignInTrigger' } }] },
      ],
      enums: [{ name: 'SmsSignInTrigger', values: [] }],
      services: [{ name: 'Radar', operations: [{ name: 'find', response: { kind: 'model', name: 'RadarDetection' } }] }],
    },
    null,
  ]);
  assert.deepEqual([...indexes.symbolScopes.get('model:BotDetection')], ['radar']);
  assert.deepEqual([...indexes.symbolScopes.get('model:SignUp')], ['radar']);
  assert.deepEqual([...indexes.symbolScopes.get('enum:SmsSignInTrigger')], ['radar']);
});

// ── SDK manifest: operations the SDK gains that the spec diff does not report ──
// The spec diff opens at the SDK-wide `.last-synced-sha`, which a scoped batch
// advances for services it did not generate. Staging Vault, then Pipes, on one
// spec leaves the Pipes batch an empty diff, and a new service is all additive,
// so compat reports nothing either: the Pipes PR had no release notes.
const MANIFEST_IR = {
  models: [],
  enums: [],
  services: [
    {
      name: 'Vault',
      operations: [
        { name: 'listObjects', httpMethod: 'get', path: '/vault/v1/kv' },
        { name: 'readObject', httpMethod: 'get', path: '/vault/v1/kv/{id}' },
      ],
    },
    {
      name: 'Pipes',
      operations: [
        { name: 'listConnectedAccounts', httpMethod: 'get', path: '/pipes/connected_accounts' },
        { name: 'deleteConnectedAccount', httpMethod: 'delete', path: '/pipes/connected_accounts/{id}' },
      ],
    },
    {
      name: 'Organizations',
      operations: [{ name: 'getAuditLogsRetention', httpMethod: 'get', path: '/organizations/{id}/audit_logs_retention' }],
    },
  ],
};
const VAULT_ROUTES = ['GET /vault/v1/kv', 'GET /vault/v1/kv/{id}'];
const PIPES_ROUTES = ['GET /pipes/connected_accounts', 'DELETE /pipes/connected_accounts/{id}'];
const sdkManifest = (routes, version = 2) => ({
  version,
  language: 'python',
  files: [],
  operations: Object.fromEntries(routes.map((route) => [route, { sdkMethod: 'method', service: 'service' }])),
});
// Same spec on both sides: the marker already names the current spec.
const manifestIndexes = (options) => buildIndexes([MANIFEST_IR, MANIFEST_IR], options);

test('a service staged after the marker passed it still gets a feature entry', () => {
  const indexes = manifestIndexes();
  const specFacts = factsFromDiff({ changes: [] }, indexes);
  assert.deepEqual(specFacts, []);
  // The compat report sees the new service, but only as additive rows.
  const compatFacts = factsFromCompat(
    { changes: [{ severity: 'additive', category: 'symbol_added', symbol: 'Pipes.list_connected_accounts' }] },
    specFacts,
    indexes,
  );
  assert.deepEqual(compatFacts, []);

  const facts = factsFromSdkManifest(
    sdkManifest(VAULT_ROUTES),
    sdkManifest([...VAULT_ROUTES, ...PIPES_ROUTES]),
    specFacts,
    indexes,
  );
  assert.deepEqual(
    facts.map((fact) => [fact.prefix, fact.scope, fact.kind, fact.detail]),
    [
      ['feat', 'pipes', 'operation-added', 'Added endpoint `DELETE /pipes/connected_accounts/{id}`.'],
      ['feat', 'pipes', 'operation-added', 'Added endpoint `GET /pipes/connected_accounts`.'],
    ],
  );
  assert.deepEqual(facts[0].symbols, ['Pipes', 'deleteConnectedAccount']);
  assert.equal(facts[0].scope_source, 'manifest_service_name');

  const allowed = scopesForServices('Pipes');
  const entries = entriesFromGroups(groupFacts(facts.filter((fact) => allowed.has(fact.scope))), []);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].prefix, 'feat');
  assert.equal(entries[0].scope, 'pipes');
  assert.equal(entries[0].docs_url, 'https://workos.com/docs/reference/pipes');
});

test('operations the spec diff already reports are not announced twice', () => {
  const indexes = manifestIndexes();
  const specFacts = factsFromDiff(
    {
      changes: [
        { kind: 'operation-added', serviceName: 'Pipes', operationName: 'listConnectedAccounts', classification: 'additive' },
        { kind: 'service-added', name: 'Vault', classification: 'additive' },
      ],
    },
    indexes,
  );
  const facts = factsFromSdkManifest(
    sdkManifest(['GET /organizations/{id}/audit_logs_retention']),
    sdkManifest(['GET /organizations/{id}/audit_logs_retention', ...VAULT_ROUTES, ...PIPES_ROUTES]),
    specFacts,
    indexes,
  );
  // The added Pipes operation and the whole added Vault service stay with the
  // spec facts; only the operation the diff missed is new here.
  assert.deepEqual(
    facts.map((fact) => fact.detail),
    ['Added endpoint `DELETE /pipes/connected_accounts/{id}`.'],
  );
});

test('a renamed path parameter is not a new operation', () => {
  const facts = factsFromSdkManifest(
    sdkManifest(['GET /vault/v1/kv', 'GET /vault/v1/kv/{object_id}']),
    sdkManifest(VAULT_ROUTES),
    [],
    manifestIndexes(),
  );
  assert.deepEqual(facts, []);
});

test('nothing is announced without a record of what the SDK held', () => {
  const indexes = manifestIndexes();
  const after = sdkManifest([...VAULT_ROUTES, ...PIPES_ROUTES]);
  // No committed manifest, the workflow's `{}` stand-in, and a manifest that
  // predates the operations map: none of them say what the SDK had.
  for (const before of [null, {}, { version: 2, files: [] }, sdkManifest([])]) {
    assert.deepEqual(factsFromSdkManifest(before, after, [], indexes), []);
  }
  // No regenerated manifest to compare with.
  assert.deepEqual(factsFromSdkManifest(sdkManifest(VAULT_ROUTES), null, [], indexes), []);
  // A format change would make every key look new.
  assert.deepEqual(factsFromSdkManifest(sdkManifest(VAULT_ROUTES, 2), sdkManifest([...VAULT_ROUTES, ...PIPES_ROUTES], 3), [], indexes), []);
});

test('a route the spec does not define is skipped rather than filed under sdk', () => {
  const facts = factsFromSdkManifest(
    sdkManifest(VAULT_ROUTES),
    sdkManifest([...VAULT_ROUTES, 'GET /not/in/the/spec']),
    [],
    manifestIndexes(),
  );
  assert.deepEqual(facts, []);
});

test('a remounted operation is filed under its post-mount service', () => {
  const before = sdkManifest(VAULT_ROUTES);
  const after = sdkManifest([...VAULT_ROUTES, 'GET /organizations/{id}/audit_logs_retention']);
  const raw = factsFromSdkManifest(before, after, [], manifestIndexes());
  assert.equal(raw[0].scope, 'organizations');
  const resolvedOperations = [
    { service: 'Organizations', method: 'GET', path: '/organizations/{id}/audit_logs_retention', derivedName: 'get_audit_logs_retention', mountOn: 'AuditLogs' },
  ];
  const mounted = factsFromSdkManifest(before, after, [], manifestIndexes({ resolvedOperations }));
  assert.equal(mounted[0].scope, 'audit_logs');
  // The symbols stay the IR names the spec facts use.
  assert.deepEqual(mounted[0].symbols, ['Organizations', 'getAuditLogsRetention']);
});

test('CLI reads the SDK manifests and scopes the new operations to the staged services', () => {
  const script = fileURLToPath(new URL('../sdk-release-metadata.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'srm-'));
  try {
    const file = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const base = [
      '--diff-report', file('diff.json', { changes: [], behaviorChanges: [], summary: {} }),
      '--old-ir', file('old-ir.json', MANIFEST_IR),
      '--new-ir', file('new-ir.json', MANIFEST_IR),
      '--strict-scopes',
    ];
    const manifests = [
      '--sdk-manifest-before', file('before.json', sdkManifest(VAULT_ROUTES)),
      '--sdk-manifest-after', file('after.json', sdkManifest([...VAULT_ROUTES, ...PIPES_ROUTES, 'GET /organizations/{id}/audit_logs_retention'])),
    ];
    const run = (args) => {
      const result = spawnSync('node', [script, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };

    // The former behavior: an empty spec diff meant no entries at all.
    assert.deepEqual(run([...base, '--services', 'Pipes']), []);

    const entries = run([...base, ...manifests, '--services', 'Pipes']);
    assert.deepEqual(
      entries.map((entry) => [entry.prefix, entry.scope]),
      [['feat', 'pipes']],
    );
    assert.match(entries[0].description, /GET \/pipes\/connected_accounts/);
    assert.match(entries[0].description, /DELETE \/pipes\/connected_accounts\/\{id\}/);

    // Full generation keeps every scope the SDK gained operations in.
    assert.deepEqual(
      run([...base, ...manifests]).map((entry) => entry.scope),
      ['organizations', 'pipes'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A new API tag has no SCOPE_DOC_URLS entry, so --strict-scopes used to fail
// until a person added one by hand (Protected Resources, PR #308). The spec's
// `tags[].externalDocs.url` now supplies the link.
const TAG_DOCS_IR = {
  services: [
    {
      name: 'Gizmos',
      operations: [
        { name: 'list', httpMethod: 'get', path: '/gizmos', tags: ['gizmos'] },
        { name: 'listParts', httpMethod: 'get', path: '/gizmos/{id}/parts', tags: ['gizmos.parts'] },
      ],
    },
    {
      name: 'Connections',
      operations: [{ name: 'list', httpMethod: 'get', path: '/connections', tags: ['connections'] }],
    },
  ],
  models: [],
  enums: [],
};

const TAG_DOC_URLS = {
  'gizmos': 'https://workos.com/docs/reference/gizmo',
  'gizmos.parts': 'https://workos.com/docs/reference/gizmo/part',
  'connections': 'https://workos.com/docs/reference/connection',
};

test('tagDocUrlsFromSpec reads externalDocs.url from each tag', () => {
  assert.deepEqual(
    tagDocUrlsFromSpec({
      tags: [
        { name: 'gizmos', externalDocs: { url: 'https://workos.com/docs/reference/gizmo' } },
        { name: 'no-docs', description: 'No link.' },
      ],
    }),
    { gizmos: 'https://workos.com/docs/reference/gizmo' },
  );
  assert.deepEqual(tagDocUrlsFromSpec(null), {});
});

test('a scope with no SCOPE_DOC_URLS entry takes the docs link of its least nested tag', () => {
  const indexes = buildIndexes([null, TAG_DOCS_IR], { tagDocUrls: TAG_DOC_URLS });
  assert.equal(indexes.scopeDocUrls.get('gizmos'), 'https://workos.com/docs/reference/gizmo');

  const entries = entriesFromGroups(
    groupFacts(factsFromDiff({ changes: [{ kind: 'service-added', name: 'Gizmos', classification: 'additive' }] }, indexes)),
    [],
    indexes,
  );
  assert.deepEqual(
    entries.map(({ scope, docs_url }) => ({ scope, docs_url })),
    [{ scope: 'gizmos', docs_url: 'https://workos.com/docs/reference/gizmo' }],
  );
});

test('a curated SCOPE_DOC_URLS entry wins over the spec tag link', () => {
  const indexes = buildIndexes([null, TAG_DOCS_IR], { tagDocUrls: TAG_DOC_URLS });
  const entries = entriesFromGroups(
    groupFacts(factsFromDiff({ changes: [{ kind: 'service-added', name: 'Connections', classification: 'additive' }] }, indexes)),
    [],
    indexes,
  );
  assert.deepEqual(
    entries.map(({ scope, docs_url }) => ({ scope, docs_url })),
    [{ scope: 'sso', docs_url: 'https://workos.com/docs/reference/sso' }],
  );
});

test('CLI --spec gives a new tag its docs link and passes --strict-scopes', () => {
  const script = fileURLToPath(new URL('../sdk-release-metadata.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'srm-'));
  try {
    const file = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
      return path;
    };
    const args = [
      script,
      '--diff-report', file('diff.json', { changes: [{ kind: 'service-added', name: 'Gizmos', classification: 'additive' }] }),
      '--old-ir', file('old-ir.json', { services: [], models: [], enums: [] }),
      '--new-ir', file('new-ir.json', TAG_DOCS_IR),
      '--strict-scopes',
    ];

    const withoutSpec = spawnSync('node', args, { encoding: 'utf8' });
    assert.notEqual(withoutSpec.status, 0);
    assert.match(withoutSpec.stderr, /has no docs_url for scope "gizmos"/);

    const spec = file(
      'spec.yaml',
      ['openapi: 3.1.1', 'tags:', '  - name: gizmos', '    externalDocs:', '      url: https://workos.com/docs/reference/gizmo', ''].join('\n'),
    );
    const withSpec = spawnSync('node', [...args, '--spec', spec], { encoding: 'utf8' });
    assert.equal(withSpec.status, 0, withSpec.stderr);
    assert.deepEqual(
      JSON.parse(withSpec.stdout).map(({ scope, docs_url }) => ({ scope, docs_url })),
      [{ scope: 'gizmos', docs_url: 'https://workos.com/docs/reference/gizmo' }],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A public-client SDK holds a slice of the spec. The spec diff covers all of
// it, so the facts are limited to what the SDK's manifests record.
const PUBLIC_IR = {
  services: [
    { name: 'SSO', operations: [
      { name: 'getProfile', httpMethod: 'get', path: '/sso/profile' },
      { name: 'getProfileAndToken', httpMethod: 'post', path: '/sso/token' },
    ] },
    { name: 'Organizations', operations: [{ name: 'create', httpMethod: 'post', path: '/organizations' }] },
  ],
  models: [],
  enums: [],
};
const PUBLIC_MANIFEST_BEFORE = {
  version: 2,
  publicClient: true,
  operations: {
    'GET /sso/profile': { sdkMethod: 'getProfile', service: 'sso' },
    'POST /sso/token': { sdkMethod: 'getProfileAndToken', service: 'sso' },
  },
  files: ['Sources/WorkOS/Models/Profile.swift', 'Sources/WorkOS/Models/SSOTokenResponse.swift'],
};
const PUBLIC_MANIFEST_AFTER = {
  version: 2,
  publicClient: true,
  operations: { 'GET /sso/profile': { sdkMethod: 'getProfile', service: 'sso' } },
  files: [
    'Sources/WorkOS/Models/Profile.swift',
    'Sources/WorkOS/Models/MFAFactor.swift',
    'Sources/WorkOS/Enums/SsoProvider.swift',
    'Sources/WorkOS/Models/AuthenticateRequestPublicClient.swift',
  ],
};

test('factsHeldBySdk keeps the facts a public-client SDK holds and drops the rest', () => {
  const indexes = buildIndexes([null, PUBLIC_IR]);
  const facts = [
    { kind: 'operation-modified', symbols: ['SSO', 'getProfile'] },
    { kind: 'operation-modified', symbols: ['Organizations', 'create'] },
    { kind: 'param-default-changed', symbols: ['Organizations', 'create', 'limit'] },
    { kind: 'operation-modified', symbols: ['Unknown', 'op'] },
    { kind: 'service-modified', symbols: ['SSO'] },
    { kind: 'service-added', symbols: ['Vault'] },
    { kind: 'model-modified', symbols: ['Profile'], modelName: 'Profile' },
    { kind: 'field-added', symbols: ['MfaFactor', 'qr_code'], modelName: 'MfaFactor' },
    { kind: 'field-removed', symbols: ['AuthenticateRequest', 'client_secret'], modelName: 'AuthenticateRequest' },
    { kind: 'value-added', symbols: ['SSOProvider', 'AppleOAuth'], enumName: 'SSOProvider', valueName: 'AppleOAuth' },
    { kind: 'value-removed', symbols: ['DirectoryState', 'linked'], enumName: 'DirectoryState', valueName: 'linked' },
    { kind: 'model-removed', symbols: ['Organization'] },
    { kind: 'enum-added', symbols: ['DirectoryState'] },
    { kind: 'webhook-added', symbols: ['dsync.activated'] },
  ];

  assert.deepEqual(
    factsHeldBySdk(facts, null, PUBLIC_MANIFEST_AFTER, indexes).map((fact) => fact.symbols.join('.')),
    ['SSO.getProfile', 'Unknown.op', 'SSO', 'Profile', 'MfaFactor.qr_code', 'AuthenticateRequest.client_secret', 'SSOProvider.AppleOAuth'],
  );
});

test('factsHeldBySdk keeps a removal of what the public-client SDK held before', () => {
  const indexes = buildIndexes([PUBLIC_IR, PUBLIC_IR]);
  const facts = [
    { kind: 'operation-removed', symbols: ['SSO', 'getProfileAndToken'] },
    { kind: 'model-removed', symbols: ['SSOTokenResponse'] },
    { kind: 'operation-removed', symbols: ['Organizations', 'create'] },
  ];

  // With the committed manifest, the lost operation and its model are the SDK's break.
  assert.deepEqual(
    factsHeldBySdk(facts, PUBLIC_MANIFEST_BEFORE, PUBLIC_MANIFEST_AFTER, indexes).map((fact) => fact.symbols.join('.')),
    ['SSO.getProfileAndToken', 'SSOTokenResponse'],
  );
  // Without it, only the regenerated surface is known.
  assert.deepEqual(factsHeldBySdk(facts, null, PUBLIC_MANIFEST_AFTER, indexes), []);
});

test('factsHeldBySdk leaves a full-mode manifest, or none, unchanged', () => {
  const facts = [{ kind: 'model-removed', symbols: ['Organization'] }];
  assert.equal(factsHeldBySdk(facts, null, { version: 2, operations: {}, files: [] }, EMPTY_INDEXES), facts);
  assert.equal(factsHeldBySdk(facts, null, null, EMPTY_INDEXES), facts);
});

test('behaviorChangesHeldBySdk keeps the default flips on operations a public-client SDK holds', () => {
  const indexes = buildIndexes([null, PUBLIC_IR]);
  const changes = [
    { kind: 'param-default-changed', serviceName: 'SSO', operationName: 'getProfile', paramName: 'order' },
    { kind: 'param-default-changed', serviceName: 'Organizations', operationName: 'create', paramName: 'order' },
    { kind: 'param-default-changed', serviceName: 'Unknown', operationName: 'op', paramName: 'order' },
    { kind: 'param-default-changed', paramName: 'order' },
  ];

  assert.deepEqual(
    behaviorChangesHeldBySdk(changes, null, PUBLIC_MANIFEST_AFTER, indexes).map((change) => change.serviceName ?? '-'),
    ['SSO', 'Unknown', '-'],
  );
  assert.equal(behaviorChangesHeldBySdk(changes, null, { version: 2, operations: {} }, indexes), changes);
});

test('sdk-behavior-changes-held.mjs filters stdin for a public-client SDK and passes bad input through', () => {
  const dir = mkdtempSync(join(tmpdir(), 'behavior-held-'));
  try {
    writeFileSync(join(dir, 'after.json'), JSON.stringify(PUBLIC_MANIFEST_AFTER));
    writeFileSync(join(dir, 'ir.json'), JSON.stringify(PUBLIC_IR));
    const script = fileURLToPath(new URL('../sdk-behavior-changes-held.mjs', import.meta.url));
    const input = JSON.stringify([
      { kind: 'param-default-changed', serviceName: 'SSO', operationName: 'getProfile', paramName: 'order' },
      { kind: 'param-default-changed', serviceName: 'Organizations', operationName: 'create', paramName: 'order' },
    ]);
    const run = (stdin) =>
      spawnSync(process.execPath, [script, '--sdk-manifest-after', join(dir, 'after.json'), '--new-ir', join(dir, 'ir.json')], {
        input: stdin,
        encoding: 'utf8',
      });

    const kept = run(input);
    assert.equal(kept.status, 0, kept.stderr);
    assert.deepEqual(JSON.parse(kept.stdout).map((change) => change.serviceName), ['SSO']);

    const passthrough = run('not json');
    assert.equal(passthrough.status, 0);
    assert.equal(passthrough.stdout, 'not json');
    assert.match(passthrough.stderr, /passing the input through/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Text changes ─────────────────────────────────────────────────────────────
// `oagen diff` reports a `summary` or a `description` that changed, each as an
// additive entry. The text is a comment in the SDK, not API: every such fact is
// a `fix`, with its own wording, and never a `feat`.
const TEXT_INDEXES = {
  ...EMPTY_INDEXES,
  operationByKey: new Map([['Vault.rekey', { httpMethod: 'post', path: '/vault/v1/keys/rekey' }]]),
};
const shownFacts = (report) =>
  factsFromDiff(report, TEXT_INDEXES).map(({ prefix, kind, symbols, detail }) => ({ prefix, kind, symbols, detail }));
const textOnlyOperation = (over = {}) => ({
  kind: 'operation-modified',
  serviceName: 'Vault',
  operationName: 'rekey',
  paramChanges: [],
  classification: 'additive',
  ...over,
});

test('a field description change is a fix with its own wording, not "Changed access"', () => {
  const report = {
    changes: [
      {
        kind: 'model-modified',
        name: 'ErrorBodyWithErrorMessageList',
        fieldChanges: [
          {
            kind: 'field-description-changed',
            fieldName: 'message',
            classification: 'additive',
            oldDescription: 'A list of human-readable error messages.',
            newDescription: 'A list of validation error messages.',
          },
        ],
        deprecatedChanged: false,
        classification: 'additive',
      },
    ],
  };
  assert.deepEqual(shownFacts(report), [
    {
      prefix: 'fix',
      kind: 'field-description-changed',
      symbols: ['ErrorBodyWithErrorMessageList', 'message'],
      detail: 'Updated the description of `ErrorBodyWithErrorMessageList.message`.',
    },
  ]);
});

test('a parameter description change is a fix, and a real parameter change beside it keeps its severity', () => {
  const report = {
    changes: [
      textOnlyOperation({
        paramChanges: [
          { kind: 'param-description-changed', paramName: 'context', paramLocation: 'query', classification: 'additive' },
          { kind: 'param-added', paramName: 'key_id', paramLocation: 'query', classification: 'additive' },
        ],
      }),
    ],
  };
  assert.deepEqual(shownFacts(report), [
    {
      prefix: 'fix',
      kind: 'param-description-changed',
      symbols: ['Vault', 'rekey', 'context'],
      detail: 'Updated the description of parameter `Vault.rekey.context`.',
    },
    {
      prefix: 'feat',
      kind: 'param-added',
      symbols: ['Vault', 'rekey', 'key_id'],
      detail: 'Added parameter `Vault.rekey.key_id`.',
    },
  ]);
});

test('an enum value description change is a fix', () => {
  const report = {
    changes: [
      {
        kind: 'enum-modified',
        name: 'PetStatus',
        valueChanges: [{ kind: 'value-description-changed', valueName: 'SOLD', classification: 'additive' }],
        deprecatedChanged: false,
        classification: 'additive',
      },
    ],
  };
  assert.deepEqual(shownFacts(report), [
    {
      prefix: 'fix',
      kind: 'value-description-changed',
      symbols: ['PetStatus', 'SOLD'],
      detail: 'Updated the description of `SOLD` in `PetStatus`.',
    },
  ]);
});

test('an operation whose summary and description changed gives one fix fact that names the endpoint', () => {
  const report = {
    changes: [
      textOnlyOperation({
        summaryChanged: true,
        oldSummary: 'Re-encrypt a data key',
        newSummary: 'Rekey a data key',
        descriptionChanged: true,
      }),
    ],
  };
  assert.deepEqual(shownFacts(report), [
    {
      prefix: 'fix',
      kind: 'operation-description-changed',
      symbols: ['Vault', 'rekey'],
      detail: 'Updated the documentation of endpoint `POST /vault/v1/keys/rekey`.',
    },
  ]);
});

test('the description of a model, an enum and a service is a fix that says what changed', () => {
  const report = {
    changes: [
      { kind: 'model-modified', name: 'DataKey', fieldChanges: [], descriptionChanged: true, classification: 'additive' },
      { kind: 'enum-modified', name: 'KeyState', valueChanges: [], descriptionChanged: true, classification: 'additive' },
      { kind: 'service-modified', name: 'Vault', descriptionChanged: true, classification: 'additive' },
    ],
  };
  assert.deepEqual(shownFacts(report), [
    { prefix: 'fix', kind: 'model-description-changed', symbols: ['DataKey'], detail: 'Updated the description of `DataKey`.' },
    { prefix: 'fix', kind: 'enum-description-changed', symbols: ['KeyState'], detail: 'Updated the description of `KeyState`.' },
    {
      prefix: 'fix',
      kind: 'service-description-changed',
      symbols: ['Vault'],
      detail: 'Updated the description of service `Vault`.',
    },
  ]);
});

test('a text change beside a new field gives a feature entry and a fix entry, each with its own facts', () => {
  const report = {
    changes: [
      {
        kind: 'model-modified',
        name: 'DataKey',
        fieldChanges: [
          { kind: 'field-added', fieldName: 'key_id', classification: 'additive' },
          { kind: 'field-description-changed', fieldName: 'encrypted_keys', classification: 'additive' },
        ],
        descriptionChanged: true,
        classification: 'additive',
      },
    ],
  };
  assert.deepEqual(
    shownFacts(report).map(({ prefix, kind }) => `${prefix} ${kind}`),
    ['feat field-added', 'fix field-description-changed', 'fix model-description-changed'],
  );
});

test('entries for text only read as documentation: one fact gives its own line, several give one summary', () => {
  const one = entriesFromGroups(
    groupFacts(factsFromDiff({ changes: [textOnlyOperation({ summaryChanged: true })] }, TEXT_INDEXES)),
    [],
  );
  assert.deepEqual(
    one.map(({ prefix, scope, summary }) => ({ prefix, scope, summary })),
    [{ prefix: 'fix', scope: 'vault', summary: 'Update the documentation of endpoint `POST /vault/v1/keys/rekey`' }],
  );

  const several = entriesFromGroups(
    groupFacts(
      factsFromDiff(
        {
          changes: [
            textOnlyOperation({ descriptionChanged: true }),
            textOnlyOperation({ operationName: 'decrypt', descriptionChanged: true }),
            { kind: 'service-modified', name: 'Vault', descriptionChanged: true, classification: 'additive' },
          ],
        },
        TEXT_INDEXES,
      ),
    ),
    [],
  );
  assert.deepEqual(
    several.map(({ prefix, scope, summary, changes }) => ({ prefix, scope, summary, facts: changes.length })),
    [{ prefix: 'fix', scope: 'vault', summary: 'Update vault documentation', facts: 3 }],
  );
});

test('a report from an oagen that reports no text gives the facts that it gave before', () => {
  // No text kind and no text flag: the mapping adds nothing.
  const report = {
    changes: [
      textOnlyOperation({ responseChanged: true }),
      { kind: 'service-modified', name: 'Vault', classification: 'additive' },
    ],
  };
  assert.deepEqual(
    shownFacts(report).map(({ prefix, kind, detail }) => ({ prefix, kind, detail })),
    [
      { prefix: 'feat', kind: 'response-changed', detail: 'Changed response for `Vault.rekey`.' },
      { prefix: 'fix', kind: 'service-modified', detail: 'Updated service `Vault`.' },
    ],
  );
});

// ── Enum value summaries ─────────────────────────────────────────────────────
// A group that only adds enum values names the values and the enum. The
// summary "Add SSO API surface" for three new values of one enum told the
// reader of a changelog that the release adds an API.
const valuesAdded = (name, valueNames) => ({
  kind: 'enum-modified',
  name,
  classification: 'additive',
  valueChanges: valueNames.map((valueName) => ({ kind: 'value-added', valueName, classification: 'additive' })),
});
const summaries = (changes, indexes = EMPTY_INDEXES) =>
  entriesFromGroups(groupFacts(factsFromDiff({ changes }, indexes)), []).map(({ prefix, scope, summary }) => ({
    prefix,
    scope,
    summary,
  }));

test('new values of one enum give a summary that names the values and the enum', () => {
  assert.deepEqual(summaries([valuesAdded('ConnectionType', ['AuthentikOIDC', 'AuthentikSAML', 'KeycloakOIDC'])]), [
    { prefix: 'feat', scope: 'sso', summary: 'Add `AuthentikOIDC`, `AuthentikSAML`, and `KeycloakOIDC` to `ConnectionType`' },
  ]);
  assert.deepEqual(summaries([valuesAdded('ConnectionType', ['AuthentikOIDC', 'KeycloakOIDC'])]), [
    { prefix: 'feat', scope: 'sso', summary: 'Add `AuthentikOIDC` and `KeycloakOIDC` to `ConnectionType`' },
  ]);
});

test('the same new values in two enums of one scope are named one time, with the scope for the enums', () => {
  assert.deepEqual(
    summaries([
      valuesAdded('ConnectionType', ['KeycloakOIDC', 'AuthentikOIDC']),
      valuesAdded('ConnectionsConnectionType', ['KeycloakOIDC', 'AuthentikOIDC']),
    ]),
    [{ prefix: 'feat', scope: 'sso', summary: 'Add `KeycloakOIDC` and `AuthentikOIDC` to SSO enums' }],
  );
});

test('more than three new values give a count in the summary', () => {
  assert.deepEqual(summaries([valuesAdded('ConnectionType', ['A', 'B', 'C', 'D'])]), [
    { prefix: 'feat', scope: 'sso', summary: 'Add 4 values to `ConnectionType`' },
  ]);
});

test('the summary shows the wire value of a new enum value', () => {
  const indexes = {
    ...EMPTY_INDEXES,
    enumWireValues: new Map([['DirectoryType.AuthentikScimV2_0', 'authentik scim v2.0']]),
  };
  assert.deepEqual(summaries([valuesAdded('DirectoryType', ['AuthentikScimV2_0', 'OktaScimV2_0'])], indexes), [
    { prefix: 'feat', scope: 'directory_sync', summary: 'Add `authentik scim v2.0` and `OktaScimV2_0` to `DirectoryType`' },
  ]);
});

test('new values beside a new enum keep the general summary', () => {
  assert.deepEqual(
    summaries([
      valuesAdded('ConnectionType', ['AuthentikOIDC', 'KeycloakOIDC']),
      { kind: 'enum-added', name: 'ConnectionState', classification: 'additive' },
    ]),
    [{ prefix: 'feat', scope: 'sso', summary: 'Add SSO API surface' }],
  );
});
