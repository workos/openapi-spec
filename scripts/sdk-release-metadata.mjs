#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load as loadYaml } from 'js-yaml';

const SCOPE_LABELS = {
  admin_portal: 'admin portal',
  agents: 'agents',
  api_keys: 'API key',
  audit_logs: 'audit log',
  authorization: 'authorization',
  connect: 'Connect',
  directory_sync: 'directory sync',
  events: 'events',
  feature_flags: 'feature flag',
  fga: 'FGA',
  groups: 'groups',
  multi_factor_auth: 'MFA',
  organization_domains: 'organization domain',
  organization_membership: 'organization membership',
  organizations: 'organization',
  passwordless: 'passwordless',
  pipes: 'Pipes',
  protected_resources: 'protected resources',
  radar: 'radar',
  roles: 'roles',
  sso: 'SSO',
  user_management: 'user management',
  vault: 'vault',
  webhooks: 'webhook',
  widgets: 'widget',
  client: 'client',
  sdk: 'SDK',
};

const SCOPE_DOC_URLS = {
  admin_portal: 'https://workos.com/docs/reference/admin-portal',
  agents: 'https://workos.com/docs/reference/agents',
  api_keys: 'https://workos.com/docs/reference/authkit/api-keys',
  audit_logs: 'https://workos.com/docs/reference/audit-logs',
  authorization: 'https://workos.com/docs/reference/fga',
  connect: 'https://workos.com/docs/reference/workos-connect/standalone',
  directory_sync: 'https://workos.com/docs/reference/directory-sync',
  events: 'https://workos.com/docs/reference/events',
  feature_flags: 'https://workos.com/docs/reference/feature-flags',
  fga: 'https://workos.com/docs/reference/fga',
  groups: 'https://workos.com/docs/reference/groups',
  multi_factor_auth: 'https://workos.com/docs/reference/authkit/mfa',
  organization_domains: 'https://workos.com/docs/reference/domain-verification',
  organization_membership: 'https://workos.com/docs/reference/authkit/organization-membership',
  organizations: 'https://workos.com/docs/reference/organization',
  pipes: 'https://workos.com/docs/reference/pipes',
  protected_resources: 'https://workos.com/docs/reference/protected-resource',
  radar: 'https://workos.com/docs/reference/radar',
  sso: 'https://workos.com/docs/reference/sso',
  user_management: 'https://workos.com/docs/reference/authkit/user',
  vault: 'https://workos.com/docs/reference/vault',
  webhooks: 'https://workos.com/docs/reference/webhooks',
  widgets: 'https://workos.com/docs/reference/widgets',
  client: 'https://workos.com/docs/reference',
};

const SERVICE_SCOPE_OVERRIDES = new Map(
  Object.entries({
    ApplicationClientSecrets: 'connect',
    Applications: 'connect',
    // `/client/token` remounts from the raw `Client` tag onto `ClientApi`;
    // its snake_case (`client_api`) is not a registered scope, `client` is.
    ClientApi: 'client',
    Connections: 'sso',
    Directories: 'directory_sync',
    DirectoryGroups: 'directory_sync',
    DirectoryUsers: 'directory_sync',
    FeatureFlagsTargets: 'feature_flags',
    MultiFactorAuthChallenges: 'multi_factor_auth',
    OrganizationsApiKeys: 'api_keys',
    // oagen 0.41.0 keeps the `API` acronym whole, so newer SDKs name the same
    // services `APIKeys` / `OrganizationsAPIKeys`; `toSnakeCase` turns those
    // into `apikeys`, which is no scope.
    APIKeys: 'api_keys',
    OrganizationsAPIKeys: 'api_keys',
    OrganizationsDataProviders: 'pipes',
    OrganizationsFeatureFlags: 'feature_flags',
    Permissions: 'authorization',
    PipesProvider: 'pipes',
    UserManagementAuthentication: 'user_management',
    UserManagementCorsOrigins: 'user_management',
    UserManagementDataProviders: 'pipes',
    UserManagementInvitations: 'user_management',
    UserManagementJWTTemplate: 'user_management',
    UserManagementMagicAuth: 'user_management',
    UserManagementMultiFactorAuthentication: 'multi_factor_auth',
    UserManagementOrganizationMembership: 'organization_membership',
    UserManagementOrganizationMembershipGroups: 'organization_membership',
    UserManagementRedirectUris: 'user_management',
    UserManagementSessionTokens: 'user_management',
    UserManagementUsers: 'user_management',
    UserManagementUsersAuthorizedApplications: 'user_management',
    UserManagementUsersFeatureFlags: 'feature_flags',
    WorkosConnect: 'connect',
  }),
);

function printHelp() {
  process.stdout.write(`Usage:
  node scripts/sdk-release-metadata.mjs --diff-report <file> --old-ir <file> --new-ir <file> [options]
  node scripts/sdk-release-metadata.mjs --spec-commit <sha> [options]

Build deterministic SDK release metadata from structured OpenAPI and compat diffs.

Inputs:
  --diff-report <file>   JSON output from "oagen diff".
  --old-ir <file>        JSON output from "oagen parse" for the previous spec.
  --new-ir <file>        JSON output from "oagen parse" for the current spec.
  --resolved-ops <file>  Optional JSON output from "oagen resolve --format json"
                         for the current spec: each operation's policy-resolved
                         (post-mount) service and method name. The emitters
                         derive per-operation param types from those names
                         (ListEventsParams from Events.list_events), not from
                         the raw operationId-derived names in --new-ir, so
                         without it a break on such a type falls back to "sdk".
  --spec <file>          Optional current OpenAPI spec. Each tag's
                         externalDocs.url gives the docs_url for a scope that
                         has no SCOPE_DOC_URLS entry, so a new API tag passes
                         --strict-scopes without a hand edit here. Defaults to
                         the new spec when --spec-commit is used.
  --compat-report <file> Optional SDK compat report JSON. When omitted and
                         --sdk-repo is given, one is derived from the checkout
                         (baseline ref vs current tree) without regenerating.
  --changed-files <file> Optional newline-delimited SDK file list for file attribution.
  --sdk-manifest-before <file>
  --sdk-manifest-after <file>
                         Optional. The SDK's .oagen-manifest.json as committed
                         and as regenerated. An operation only the regenerated
                         one records is new to the SDK, and gets a feature
                         entry when the spec diff does not already report it:
                         a service staged for the first time whose operations
                         reached the spec before the diff window opened.
                         When the regenerated manifest records a public-client
                         SDK (publicClient: true), spec changes to operations,
                         models and enums the SDK holds in neither manifest
                         are left out: a public SDK holds a slice of the spec.
  --services <csv>       Optional comma-separated post-mount service names (the
                         batch's staged scope). Restricts entries to those
                         services' scopes so the title/notes describe only what
                         the batch generated. Omit for full generation.

Commit convenience:
  --spec-commit <sha>    Use the spec state at this openapi-spec commit, then diff
                         against the previous spec-changing commit.
  --spec-base-commit <sha>
                         With --spec-commit: diff from this openapi-spec commit
                         instead. Pass the spec the SDK was generated from (see
                         scripts/resolve-spec-baseline.mjs) to cover the same
                         window generate-prs.yml does.
  --openapi-repo <path>  openapi-spec checkout for --spec-commit. Defaults to cwd.
  --spec-path <path>     Spec path in the repo. Defaults to spec/open-api-spec.yaml.
  --sdk-repo <path>      SDK checkout used to derive changed files and, when
                         --compat-report is omitted, an SDK compat report.
  --sdk-base <rev>       Diff base for --sdk-repo. Defaults to origin/main...HEAD.
  --lang <language>      SDK language for compat extraction. Inferred from the
                         --sdk-repo basename (e.g. workos-python → python).

Output:
  --format json          Default. Emits entries consumed by generate-prs.yml.
                         Includes scope_sources/scope_candidates provenance.
  --format changelog     Emits markdown sections for manual .changelog-pending repair.
                         Known scopes include docs_url metadata and render as
                         docs links in changelog markdown.
  --strict-scopes        Fail when a user-facing entry resolves to sdk or lacks
                         docs_url metadata.
  --pr-number <number>   Optional, changelog format only. Adds a linked PR heading.
  --pr-url <url>         Optional, changelog format only. Adds a linked PR heading.
  --output <file>        Write output to a file instead of stdout.

Examples:
  node scripts/sdk-release-metadata.mjs --spec-commit dee95fc --sdk-repo ../backend/workos-dotnet

  node scripts/sdk-release-metadata.mjs \\
    --spec-commit dee95fc \\
    --sdk-repo ../backend/workos-dotnet \\
    --format changelog \\
    --pr-number 263 \\
    --pr-url https://github.com/workos/workos-dotnet/pull/263
`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      args.help = 'true';
      continue;
    }
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    args[key] = value;
  }
  return args;
}

function readJson(path, fallback) {
  if (!path || !existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readLines(path) {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function changedFilesFromArgs(args) {
  if (args['changed-files']) return readLines(args['changed-files']);
  if (!args['sdk-repo']) return [];
  const base = args['sdk-base'] ?? 'origin/main...HEAD';
  return run('git', ['-C', args['sdk-repo'], 'diff', '--name-only', base])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function run(command, args, opts = {}) {
  try {
    return execFileSync(command, args, {
      cwd: opts.cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (opts.allowExitCodes?.includes(err.status)) return err.stdout;
    throw err;
  }
}

function git(repo, args) {
  return run('git', ['-C', repo, ...args]).trim();
}

function prepareSpecInputs(args) {
  if (!args['spec-commit']) return args;

  const repo = args['openapi-repo'] ?? process.cwd();
  const specPath = args['spec-path'] ?? 'spec/open-api-spec.yaml';
  const commit = args['spec-commit'];
  const tmp = mkdtempSync(join(tmpdir(), 'sdk-release-metadata-'));

  try {
    const currentSpecCommit = git(repo, ['log', '--format=%H', '-n', '1', commit, '--', specPath]);
    if (!currentSpecCommit) {
      throw new Error(`No spec commit found at or before ${commit} for ${specPath}`);
    }
    // generate-prs.yml diffs from the spec the SDK was last generated from
    // (scripts/resolve-spec-baseline.mjs), which is usually several spec
    // commits back; --spec-base-commit reproduces that window by hand.
    const previousCommit = args['spec-base-commit']
      ? git(repo, ['rev-parse', '--verify', `${args['spec-base-commit']}^{commit}`])
      : git(repo, ['log', '--format=%H', '-n', '1', `${currentSpecCommit}^`, '--', specPath]);
    if (!previousCommit) {
      throw new Error(`No previous spec commit found before ${currentSpecCommit} for ${specPath}`);
    }

    const oldSpecPath = join(tmp, 'old-open-api-spec.yaml');
    const newSpecPath = join(tmp, 'new-open-api-spec.yaml');
    const oldIrPath = join(tmp, 'old-ir.json');
    const newIrPath = join(tmp, 'new-ir.json');
    const diffPath = join(tmp, 'diff-report.json');
    const resolvedOpsPath = join(tmp, 'resolved-ops.json');

    writeFileSync(oldSpecPath, run('git', ['-C', repo, 'show', `${previousCommit}:${specPath}`]));
    writeFileSync(newSpecPath, run('git', ['-C', repo, 'show', `${commit}:${specPath}`]));
    writeFileSync(oldIrPath, run('npx', ['oagen', 'parse', '--spec', oldSpecPath], { cwd: repo }));
    writeFileSync(newIrPath, run('npx', ['oagen', 'parse', '--spec', newSpecPath], { cwd: repo }));
    // Policy-resolved operation names for the new spec (see --resolved-ops).
    // Fails open: this checkout's resolution policy may reject a historical
    // spec, and without the file the classifier only loses the policy-named
    // synthetic param types — the behavior before --resolved-ops existed.
    try {
      writeFileSync(
        resolvedOpsPath,
        run('npx', ['oagen', 'resolve', '--spec', newSpecPath, '--format', 'json'], { cwd: repo }),
      );
    } catch (err) {
      process.stderr.write(
        `[sdk-release-metadata] oagen resolve failed; continuing without policy-resolved names: ${err.message}\n`,
      );
    }
    writeFileSync(
      diffPath,
      run('npx', ['oagen', 'diff', '--old', oldSpecPath, '--new', newSpecPath], {
        cwd: repo,
        allowExitCodes: [1, 2],
      }),
    );

    return {
      ...args,
      'diff-report': args['diff-report'] ?? diffPath,
      'old-ir': args['old-ir'] ?? oldIrPath,
      'new-ir': args['new-ir'] ?? newIrPath,
      'resolved-ops': args['resolved-ops'] ?? resolvedOpsPath,
      // Absolute path to the spec at the requested commit, so a downstream
      // compat derivation extracts against that historical spec rather than the
      // current checkout (see prepareCompatInputs).
      _specPath: newSpecPath,
      _tmpdir: tmp,
    };
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

function inferLanguage(sdkRepo) {
  const base =
    String(sdkRepo)
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? '';
  const match = base.match(/^workos-(.+)$/);
  return match ? match[1] : base;
}

// Derive an SDK compat report from an existing checkout WITHOUT regenerating
// the SDK: snapshot the current tree (candidate) and the tree at the base ref
// (baseline, via a throwaway git worktree), then diff. This lets the changelog
// surface SDK-surface changes — e.g. a method rename — that the spec diff alone
// cannot see. Fails open: any problem just means the changelog is built from
// the spec diff only. Skipped when --compat-report is passed explicitly (so
// CI, which supplies its own per-language reports, is unaffected).
function prepareCompatInputs(args) {
  if (!args['sdk-repo'] || args['compat-report']) return args;

  const sdkRepo = args['sdk-repo'];
  const lang = args.lang ?? inferLanguage(sdkRepo);
  const openapiRepo = args['openapi-repo'] ?? process.cwd();
  // Prefer the spec snapshot pinned by prepareSpecInputs (--spec-commit) so a
  // historical changelog repair extracts compat against that commit's spec, not
  // whatever is checked out now. Falls back to the working-tree spec otherwise.
  const specPath = args._specPath ?? join(openapiRepo, args['spec-path'] ?? 'spec/open-api-spec.yaml');
  const rawBase = args['sdk-base'] ?? 'origin/main...HEAD';
  const leftRef = rawBase.split(/\.\.\.?/)[0] || 'origin/main';

  const tmp = mkdtempSync(join(tmpdir(), 'sdk-release-compat-'));
  const baselineSrc = join(tmp, 'baseline-src');
  let worktreeAdded = false;
  let succeeded = false;
  try {
    const baselineCommit = rawBase.includes('...')
      ? git(sdkRepo, ['merge-base', leftRef, 'HEAD'])
      : git(sdkRepo, ['rev-parse', leftRef]);

    git(sdkRepo, ['worktree', 'add', '--detach', baselineSrc, baselineCommit]);
    worktreeAdded = true;

    const baselineOut = join(tmp, 'baseline');
    const candidateOut = join(tmp, 'candidate');
    mkdirSync(baselineOut, { recursive: true });
    mkdirSync(candidateOut, { recursive: true });

    const extract = (sdkPath, output) =>
      run('npx', ['oagen', 'compat-extract', '--lang', lang, '--sdk-path', sdkPath, '--output', output, '--spec', specPath], {
        cwd: openapiRepo,
      });
    extract(baselineSrc, baselineOut);
    extract(sdkRepo, candidateOut);

    const reportPath = join(tmp, 'compat-report.json');
    run(
      'npx',
      [
        'oagen',
        'compat-diff',
        '--baseline',
        join(baselineOut, '.oagen-compat-snapshot.json'),
        '--candidate',
        join(candidateOut, '.oagen-compat-snapshot.json'),
        '--output',
        reportPath,
        '--fail-on',
        'none',
      ],
      { cwd: openapiRepo, allowExitCodes: [1] },
    );

    succeeded = true;
    return { ...args, 'compat-report': reportPath, _compatTmpdir: tmp };
  } catch (err) {
    process.stderr.write(
      `warning: could not derive SDK compat report (${err.message}); changelog will use the spec diff only\n`,
    );
    return args;
  } finally {
    if (worktreeAdded) {
      try {
        git(sdkRepo, ['worktree', 'remove', '--force', baselineSrc]);
      } catch {
        try {
          git(sdkRepo, ['worktree', 'prune']);
        } catch {
          // best-effort cleanup
        }
      }
    }
    if (!succeeded) rmSync(tmp, { recursive: true, force: true });
  }
}

function toSnakeCase(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function normalize(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function pascalCase(value) {
  return String(value)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function sortStable(values) {
  return [...values].sort((a, b) => a.localeCompare(b));
}

export function publicScopeFromService(serviceName) {
  if (!serviceName) return 'sdk';
  if (SERVICE_SCOPE_OVERRIDES.has(serviceName)) return SERVICE_SCOPE_OVERRIDES.get(serviceName);
  // Agents sub-services (`agents.registrations`, `agents.blueprints`, ...) all
  // document under the single agents reference page.
  if (serviceName.startsWith('Agents')) return 'agents';
  if (serviceName.startsWith('Directory')) return 'directory_sync';
  if (serviceName.startsWith('FeatureFlags')) return 'feature_flags';
  if (serviceName.startsWith('MultiFactorAuth')) return 'multi_factor_auth';
  if (serviceName.startsWith('OrganizationDomains')) return 'organization_domains';
  if (serviceName.startsWith('Organizations')) return 'organizations';
  if (serviceName.startsWith('UserManagement')) return 'user_management';
  return toSnakeCase(serviceName);
}

// Map a `--services` selection (post-mount service names, comma-separated, as the
// SDK bot passes them) to the set of changelog SCOPE keys those services own.
// A scoped batch's release notes and PR title must describe only the staged
// services — otherwise an unrelated change that happened to land in the spec
// between staging and generation (a watermark/drift skew) drives the title, e.g.
// a Pipes-only batch getting titled "Add `resource_type_slug` to authorization
// models". Returns null when nothing is selected (full generation) so callers
// keep every scope. `'true'` is the no-value sentinel from parseArgs.
export function scopesForServices(servicesArg) {
  if (!servicesArg || servicesArg === 'true') return null;
  const names = String(servicesArg)
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  return new Set(names.map((name) => publicScopeFromService(name)));
}

function scopeFromName(name) {
  if (!name) return 'sdk';

  // Connected accounts belong to Pipes, not the broader Connect* family below.
  if (/ConnectedAccount|DataIntegration|Pipe/.test(name)) return 'pipes';
  if (/SessionAuthenticate/.test(name)) return 'user_management';
  if (/WebhookEndpointEvents|Webhook/.test(name)) return 'webhooks';
  // oagen 0.41.0 keeps the `API` acronym whole (`APIKeyCreatedDataOwner`), so
  // both spellings must match.
  if (/^(Expire|Organization|User)?(ApiKey|APIKey)/.test(name)) return 'api_keys';
  if (/^(Dsync|Directory)/.test(name)) return 'directory_sync';
  // Unanchored so mid-name radar surfaces (`AuthenticateWithRadarSmsChallengeParams`)
  // resolve to `radar`, matching the `scopeFromFile` `/radar/` rule.
  if (/Radar/.test(name)) return 'radar';
  if (/^(Vault|Object$|ObjectMetadata|ObjectSummary|ObjectVersion|ObjectWithoutValue)/.test(name)) return 'vault';
  // Unanchored so operation-derived param types keep the audit-logs scope:
  // `UpdateOrganizationAuditLogsRetentionParams` is the synthetic `*Params`
  // type for `PUT /organizations/{id}/audit_logs_retention`, so it has no IR
  // counterpart to resolve against and only the name is left to go on.
  if (/AuditLog/.test(name)) return 'audit_logs';
  // `/agents/*` standalone surface (`Agents.create_validate`, `.get_registration`,
  // `.update_attempts`) and agent-registration types.
  if (/^Agent/.test(name)) return 'agents';
  // `/client/token` issuance (`ClientApi.create_token`). Distinct root from the
  // bare `Client` the compat client rule already maps.
  if (/^ClientApi/.test(name)) return 'client';
  // Connect application secrets (`CreateApplicationSecret`, `NewConnectApplicationSecret`);
  // the `Create`/`New` prefixes dodge the anchored `Application|Connect` rule below.
  if (/ApplicationSecret/.test(name)) return 'connect';
  // Match the SSO `Connection` model before the broader `Connect*` family.
  // Otherwise `Connection` is classified as Connect even when IR ownership
  // unambiguously points at the SSO service.
  if (/^(Connection|SSO|Sso)/.test(name)) return 'sso';
  // `getProfileAndToken` is oagen's legacy method name for `SSO.token`; the
  // rename lives inside the generator, so param types derived from it
  // (`GetProfileAndTokenParams`) have no IR counterpart to resolve against.
  if (/ProfileAndToken/.test(name)) return 'sso';
  if (/^(Application|Connect|UserObject$|ApplicationCredentials|ExternalAuth|RedirectUriInput)/.test(name)) return 'connect';
  if (/^(Group|CreateGroup|UpdateGroup)/.test(name)) return 'groups';
  if (/OrganizationMembership/.test(name)) return 'organization_membership';
  if (/^OrganizationDomain/.test(name)) return 'organization_domains';
  if (/^DomainVerification/.test(name)) return 'organization_domains';
  if (/^Organization/.test(name)) return 'organizations';
  if (/^(AuthenticationFactor|AuthenticationChallenge|ChallengeAuthenticationFactor|MultiFactor|Mfa|MFA)/.test(name)) {
    return 'multi_factor_auth';
  }
  // Inline `authentication.*_failed` / `authentication.sso_timed_out` event
  // payload error types (`AuthenticationEmailVerificationFailedDataError`,
  // `AuthenticationSSOTimedOutDataError`). The emitters synthesize these names
  // for the inline `data.error` objects, so they never appear in the spec and
  // no IR service owns them; only this rule can place them. `^Authenticate`
  // below does not match the `Authentication…` spelling. Kept after the MFA
  // rule so `AuthenticationFactor` / `AuthenticationChallenge` stay there, and
  // `AuthenticationRadar*` already resolved to `radar` above.
  if (/^Authentication/.test(name)) return 'user_management';
  if (/^(FeatureFlag|Flag)/.test(name)) return 'feature_flags';
  // Waitlist types are event-payload-only (`waitlist_user.*` events), so no IR
  // service owns them; the AuthKit waitlist lives under user management.
  // `^Authenticate` covers `AuthenticateResponse*` and its synthetic enum
  // literals (`AuthenticateResponseAuthenticationMethodLiteral.DiscordOAuth`);
  // unanchored `AuthenticationMethod` catches emitters that name the bare enum.
  // Radar authenticate surfaces already resolved to `radar` above.
  if (/^(Waitlist|Authenticate)|AuthenticationMethod/.test(name)) return 'user_management';
  if (/^(Invitation|MagicAuth|PasswordReset|RevokeSession|Session|User|CreateUser|UpdateUser|EmailChange)/.test(name)) {
    return 'user_management';
  }
  if (/^(Role|Permission|Authorization)/.test(name)) return 'authorization';
  if (/^Widget/.test(name)) return 'widgets';
  // Resource-export types are event-payload-only (`resource_export.*` events),
  // so no IR service owns them and only the name rule can place them.
  if (/^(Event|ResourceExport)/.test(name)) return 'events';
  // Admin Portal service surface (`AdminPortal.generate_link`) and its
  // generate-link intent options (`GenerateLinkDto`). The service scope equals
  // `toSnakeCase('AdminPortal')` (`admin_portal`), so factsFromCompat falls back
  // to this name rule; without it the surface resolves to `sdk`. The SSO and
  // domain-verification variants resolve to their own scopes via the rules
  // above; `IntentOptions$` catches the bare aggregate and any other
  // intent-options type not otherwise classified.
  if (/^AdminPortal/.test(name)) return 'admin_portal';
  if (/IntentOptions$/.test(name)) return 'admin_portal';

  return 'sdk';
}

function scopeFromFile(path) {
  const normalized = normalize(path);
  if (/apikey|apikeys|api_keys/.test(normalized)) return 'api_keys';
  if (/webhook/.test(normalized)) return 'webhooks';
  if (/auditlog|auditlogs|audit_logs/.test(normalized)) return 'audit_logs';
  if (/directorysync|directory_sync|dsync/.test(normalized)) return 'directory_sync';
  if (/radar/.test(normalized)) return 'radar';
  if (/vault|vaultobject/.test(normalized)) return 'vault';
  if (/connectedaccount|dataintegration|pipes/.test(normalized)) return 'pipes';
  if (/connect|applicationcredential|externalauth|userobject/.test(normalized)) return 'connect';
  if (/featureflag|featureflags|feature_flags/.test(normalized)) return 'feature_flags';
  if (/multifactorauth|multi_factor_auth|mfa/.test(normalized)) return 'multi_factor_auth';
  if (/organizationdomain|organizationdomains|organization_domains|domainverification|domain_verification/.test(normalized)) return 'organization_domains';
  if (/organizationmembership|organizationmemberships/.test(normalized)) return 'organization_membership';
  if (/organization|organizations/.test(normalized)) return 'organizations';
  if (/user_management|usermanagement|revoke_session|revokesession|createuser|updateuser/.test(normalized)) {
    return 'user_management';
  }
  if (/sso|connection/.test(normalized)) return 'sso';
  if (/group/.test(normalized)) return 'groups';
  if (/permission|role|authorization/.test(normalized)) return 'authorization';
  if (/widget/.test(normalized)) return 'widgets';
  return 'sdk';
}

function labelForScope(scope) {
  return SCOPE_LABELS[scope] ?? scope.replaceAll('_', ' ');
}

// The curated SCOPE_DOC_URLS entry wins. Otherwise use the docs link that the
// spec gives the scope's tag (`tags[].externalDocs.url`, see scopeDocUrls in
// buildIndexes).
function docsUrlForScope(scope, indexes) {
  return SCOPE_DOC_URLS[scope] ?? indexes?.scopeDocUrls?.get(scope);
}

// Tag name → `externalDocs.url` from an OpenAPI document's top-level `tags`.
export function tagDocUrlsFromSpec(spec) {
  const urls = {};
  for (const tag of spec?.tags ?? []) {
    const url = tag?.externalDocs?.url;
    if (tag?.name && typeof url === 'string' && url) urls[tag.name] = url;
  }
  return urls;
}

function readTagDocUrls(path) {
  if (!path || !existsSync(path)) return {};
  return tagDocUrlsFromSpec(loadYaml(readFileSync(path, 'utf8')));
}

function code(value) {
  return `\`${value}\``;
}

// Drill through wrappers (list/optional/etc.) to the underlying model or enum
// name, so a response/request type can be named in the changelog.
function primaryTypeName(type) {
  if (!type || typeof type !== 'object') return null;
  if ((type.kind === 'model' || type.kind === 'enum') && type.name) return type.name;
  return primaryTypeName(type.inner) ?? primaryTypeName(type.items) ?? null;
}

// `METHOD /path` with the path-parameter names blanked. A parameter can be
// renamed without the route changing, so routes are compared by shape.
function routeIdentity(method, path) {
  return `${String(method ?? '').toUpperCase()} ${String(path ?? '').replace(/\{[^}]*\}/g, '{}')}`;
}

// `resolvedOperations` is the JSON array from `oagen resolve --format json`
// (see --resolved-ops): per operation, the policy-resolved post-mount service
// (`mountOn`, else `service`) and method name (`derivedName`). It is keyed here
// by HTTP method + path so it joins the IR without depending on either side's
// naming. Optional; without it only the raw operationId-derived names are
// available for synthesized param types.
export function buildIndexes(specs, { resolvedOperations = [], tagDocUrls = {} } = {}) {
  const modelByName = new Map();
  const enumByName = new Map();
  const enumWireValues = new Map();
  const symbolScopes = new Map();
  const operationByKey = new Map();
  // Route identity → the operation's IR names plus its post-mount service, so
  // an SDK manifest (keyed by route) joins the IR. The new spec is indexed
  // last and wins.
  const operationByRoute = new Map();
  const serviceNames = new Set();
  // Per-side (old vs new) maps of operation → response/request type name, used
  // to describe *what* changed in a modified operation. specs is [oldIr, newIr].
  const responseTypeByKey = { old: new Map(), new: new Map() };
  const requestTypeByKey = { old: new Map(), new: new Map() };
  specs.forEach((spec, i) => {
    const slot = i === 0 ? 'old' : 'new';
    for (const service of spec?.services ?? []) {
      for (const operation of service.operations ?? []) {
        const key = `${service.name}.${operation.name}`;
        const resp = primaryTypeName(operation.response);
        if (resp) responseTypeByKey[slot].set(key, resp);
        const req = primaryTypeName(operation.requestBody);
        if (req) requestTypeByKey[slot].set(key, req);
      }
    }
  });

  for (const spec of specs.filter(Boolean)) {
    for (const model of spec.models ?? []) modelByName.set(model.name, model);
    for (const enm of spec.enums ?? []) {
      enumByName.set(enm.name, enm);
      for (const value of enm.values ?? []) {
        enumWireValues.set(`${enm.name}.${value.name}`, value.value ?? value.name);
      }
    }
  }

  const addScope = (kind, name, scope) => {
    if (!name || !scope) return;
    const key = `${kind}:${name}`;
    const set = symbolScopes.get(key) ?? new Set();
    set.add(scope);
    symbolScopes.set(key, set);
  };

  // The emitters synthesize per-operation parameter models the IR never names
  // (`SSO.token` + query params → a generated `TokenQuery` class), so a compat
  // report can break on a symbol no IR model matches. Kept separate from
  // symbolScopes so a real IR model (e.g. `TokenBody`) is never made ambiguous
  // by a synthesized twin; only compat-fact resolution consults this map.
  const syntheticSymbolScopes = new Map();
  const addSyntheticScope = (name, scope) => {
    if (!name || !scope) return;
    const set = syntheticSymbolScopes.get(name) ?? new Set();
    set.add(scope);
    syntheticSymbolScopes.set(name, set);
  };

  const routeKey = (method, path) => `${String(method ?? '').toUpperCase()} ${path ?? ''}`;
  const resolvedByRoute = new Map();
  for (const op of Array.isArray(resolvedOperations) ? resolvedOperations : []) {
    if (!op?.path || !op.method) continue;
    resolvedByRoute.set(routeKey(op.method, op.path), {
      name: op.derivedName,
      service: op.mountOn || op.service,
    });
  }

  // Scope → docs URL from the spec's tag links (`tagDocUrls`), for scopes that
  // SCOPE_DOC_URLS does not list. An operation's tags give the URL to both the
  // scope of its raw IR service and the scope of its post-mount service. When
  // several tags land in one scope, the least nested tag wins
  // (`agents` over `agents.blueprints`), then the first one seen.
  const scopeDocUrls = new Map();
  const scopeDocDepth = new Map();
  const addScopeDocUrl = (scope, tag) => {
    const url = tagDocUrls[tag];
    if (!scope || !url) return;
    const depth = tag.split('.').length;
    if (scopeDocUrls.has(scope) && scopeDocDepth.get(scope) <= depth) return;
    scopeDocUrls.set(scope, url);
    scopeDocDepth.set(scope, depth);
  };
  for (const spec of [...specs].reverse().filter(Boolean)) {
    for (const service of spec.services ?? []) {
      for (const operation of service.operations ?? []) {
        const resolved = resolvedByRoute.get(routeKey(operation.httpMethod, operation.path));
        const scopes = new Set([publicScopeFromService(service.name)]);
        if (resolved?.service) scopes.add(publicScopeFromService(resolved.service));
        for (const tag of operation.tags ?? []) {
          for (const scope of scopes) addScopeDocUrl(scope, tag);
        }
      }
    }
  }

  const collectTypeRefs = (type, out) => {
    if (!type || typeof type !== 'object') return;
    if (type.kind === 'model') out.models.add(type.name);
    if (type.kind === 'enum') out.enums.add(type.name);
    if (type.inner) collectTypeRefs(type.inner, out);
    if (type.items) collectTypeRefs(type.items, out);
    if (type.values) collectTypeRefs(type.values, out);
    for (const variant of type.variants ?? []) collectTypeRefs(variant, out);
  };

  const collectModelClosure = (modelName, out, seen = new Set()) => {
    if (!modelName || seen.has(modelName)) return;
    seen.add(modelName);
    out.models.add(modelName);
    const model = modelByName.get(modelName);
    if (!model) return;
    for (const field of model.fields ?? []) {
      const nested = { models: new Set(), enums: new Set() };
      collectTypeRefs(field.type, nested);
      for (const enumName of nested.enums) out.enums.add(enumName);
      for (const nestedModel of nested.models) collectModelClosure(nestedModel, out, seen);
    }
    // Discriminated unions (`allOf` + `oneOf` with a mapping, the `EventSchema`
    // shape) carry their variants only in the mapping, not as fields. Without
    // this, variant models the emitters name from the discriminator value
    // (`BotDetection`, `SignUp` under `RadarDetection.evidence`) have no IR owner.
    for (const variant of Object.values(model.discriminator?.mapping ?? {})) {
      collectModelClosure(variant, out, seen);
    }
  };

  for (const spec of specs.filter(Boolean)) {
    for (const service of spec.services ?? []) {
      const scope = publicScopeFromService(service.name);
      serviceNames.add(service.name);
      for (const operation of service.operations ?? []) {
        operationByKey.set(`${service.name}.${operation.name}`, operation);
        // The resolution policy may rename the operation (`list` →
        // `list_events`) and remount it on another service.
        const resolved = resolvedByRoute.get(routeKey(operation.httpMethod, operation.path));
        if (operation.httpMethod && operation.path) {
          operationByRoute.set(routeIdentity(operation.httpMethod, operation.path), {
            serviceName: service.name,
            operationName: operation.name,
            mountedService: resolved?.service ?? service.name,
            httpMethod: operation.httpMethod,
            path: operation.path,
          });
        }

        const direct = { models: new Set(), enums: new Set() };
        for (const param of [
          ...(operation.pathParams ?? []),
          ...(operation.queryParams ?? []),
          ...(operation.headerParams ?? []),
        ]) {
          collectTypeRefs(param.type, direct);
        }
        collectTypeRefs(operation.requestBody, direct);
        collectTypeRefs(operation.response, direct);
        for (const response of operation.successResponses ?? []) collectTypeRefs(response.type, direct);
        for (const error of operation.errors ?? []) collectTypeRefs(error.type, direct);

        const all = { models: new Set(), enums: new Set(direct.enums) };
        for (const modelName of direct.models) collectModelClosure(modelName, all);
        for (const modelName of all.models) addScope('model', modelName, scope);
        for (const enumName of all.enums) addScope('enum', enumName, scope);

        const hasParams =
          (operation.queryParams?.length ?? 0) > 0 ||
          (operation.pathParams?.length ?? 0) > 0 ||
          Boolean(operation.requestBody);
        if (hasParams) {
          // The emitters name the param type from the resolved name and file
          // it under the post-mount service. When that mapping is available it
          // owns every synthesized name for the operation — the raw-named twin
          // included, so a rename that keeps the same base never splits into
          // two scopes.
          const syntheticScope = resolved?.service ? publicScopeFromService(resolved.service) : scope;
          const bases = new Set([pascalCase(operation.name)]);
          if (resolved?.name) bases.add(pascalCase(resolved.name));
          for (const base of bases) {
            for (const suffix of ['Query', 'Body', 'Params', 'Options']) {
              addSyntheticScope(`${base}${suffix}`, syntheticScope);
            }
          }
        }
      }
    }
  }

  const typeNames = new Set([...modelByName.keys(), ...enumByName.keys()]);
  return {
    enumWireValues,
    symbolScopes,
    syntheticSymbolScopes,
    operationByKey,
    operationByRoute,
    responseTypeByKey,
    requestTypeByKey,
    serviceNames,
    typeNames,
    scopeDocUrls,
  };
}

function resolveServiceScope(serviceName) {
  const scope = publicScopeFromService(serviceName);
  const snake = toSnakeCase(serviceName);
  const source = SERVICE_SCOPE_OVERRIDES.has(serviceName)
    ? 'service_override'
    : scope === snake
      ? 'service_name'
      : 'service_rule';
  return { scope, source, candidates: [scope] };
}

function resolveSymbolScope(kind, name, indexes) {
  const refs = indexes.symbolScopes.get(`${kind}:${name}`);
  const candidates = refs ? sortStable([...refs]) : [];
  const fallback = scopeFromName(name);

  if (fallback !== 'sdk') {
    return {
      scope: fallback,
      source: candidates.includes(fallback) ? 'name_and_ir' : 'name',
      candidates,
    };
  }

  if (candidates.length === 1) {
    return { scope: candidates[0], source: 'ir', candidates };
  }
  if (candidates.length > 1) {
    return { scope: candidates[0], source: 'ir_ambiguous', candidates };
  }

  return { scope: 'sdk', source: 'unresolved', candidates: [] };
}

function scopeFields(resolution) {
  return {
    scope: resolution.scope,
    scope_source: resolution.source,
    scope_candidates: resolution.candidates,
  };
}

function enumDisplay(enumName, valueName, indexes) {
  const wire = indexes.enumWireValues.get(`${enumName}.${valueName}`);
  if (wire) return `\`${wire}\``;
  return `\`${valueName}\``;
}

function severityToPrefix(severity) {
  if (severity === 'breaking') return 'feat!';
  if (severity === 'additive') return 'feat';
  return 'fix';
}

// Per policy, only a changed call signature or a removed/renamed *type* is
// breaking. Field-, enum-value-, and response/request-shape changes are backend
// API changes — never breaking, even when the spec differ classifies them so.
// Cap those kinds: a would-be-breaking severity becomes `fix` (it is neither a
// feature nor a major bump); additive severities pass through unchanged.
const BACKEND_ONLY_DIFF_KINDS = new Set([
  'field-added',
  'field-removed',
  'field-type-changed',
  'field-format-changed',
  'field-required-changed',
  'field-access-changed',
  'value-removed',
  'value-modified',
  'response-changed',
  'request-body-changed',
  'errors-changed',
]);
// Pure additions can't break a caller and aren't a fix — a new field/value is a
// feature. Floor these at `additive` (→ feat) regardless of what the differ
// classified them as: it sometimes flags an added field `breaking` (reads it as
// a request-shape tightening), which the backend-only cap below would otherwise
// collapse to `fix`, and a missing/odd classification would fall through to
// `fix` via severityToPrefix. Either way a new field would land under **Fixes**
// while the release bumped minor — see model-added/enum-added, hardcoded the
// same way.
const ADDITIVE_DIFF_KINDS = new Set(['field-added', 'value-added']);
// A change to the text of the spec (a `summary`, a `description`) changes the
// comments that an emitter writes into the SDK, not the API. `oagen diff`
// classifies each as `additive`, which reads as a feature here. A text change is
// not a feature and not a break: record it as `fix`, so the SDK gets a patch
// release that carries the new comments.
const TEXT_DIFF_KINDS = new Set([
  'field-description-changed',
  'param-description-changed',
  'value-description-changed',
]);
// The fact kinds that say only that text changed: the nested kinds above, and
// the ones factsFromDiff makes from a `summaryChanged` or `descriptionChanged`
// flag on a model, an enum, an operation or a service.
const TEXT_FACT_KINDS = new Set([
  ...TEXT_DIFF_KINDS,
  'model-description-changed',
  'enum-description-changed',
  'operation-description-changed',
  'service-description-changed',
]);
function capSeverity(kind, severity) {
  if (TEXT_DIFF_KINDS.has(kind)) return 'fix';
  if (ADDITIVE_DIFF_KINDS.has(kind)) return 'additive';
  return BACKEND_ONLY_DIFF_KINDS.has(kind) && severity === 'breaking' ? 'fix' : severity;
}

function addFact(facts, fact) {
  const severity = ['breaking', 'additive', 'fix'].includes(fact.severity) ? fact.severity : 'fix';
  facts.push({
    symbols: [],
    scope_source: 'unknown',
    scope_candidates: [],
    ...fact,
    severity,
    prefix: severityToPrefix(severity),
  });
}

function operationDetail(change, indexes, action) {
  const operation = indexes.operationByKey.get(`${change.serviceName}.${change.operationName}`);
  if (operation?.httpMethod && operation?.path) {
    return `${action} endpoint \`${operation.httpMethod.toUpperCase()} ${operation.path}\`.`;
  }
  return `${action} operation in \`${change.serviceName}\`.`;
}

// `oagen diff` reports more than server-default flips in `behaviorChanges`: the
// array is a union discriminated by `kind`, which also carries deprecation,
// security and extension changes. Only `param-default-changed` is a
// service-scoped behavior break that the loop at the end of factsFromDiff
// describes. Every other kind mirrors an entry in `changes`, the main loop's
// input, and is keyed by whatever it describes (a model, an enum, a webhook)
// rather than by a service and parameter. Reading one as a default flip produced
// a breaking fact with an empty symbol in the `sdk` fallback scope, or a
// spurious break on the service when the change sat on an operation.
export function isParamDefaultChange(behaviorChange) {
  return behaviorChange?.kind === 'param-default-changed';
}

export function factsFromDiff(diffReport, indexes) {
  const facts = [];
  for (const change of diffReport.changes ?? []) {
    if (change.kind === 'model-added') {
      const scope = resolveSymbolScope('model', change.name, indexes);
      addFact(facts, {
        severity: 'additive',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.name],
        detail: `Added model \`${change.name}\`.`,
      });
    } else if (change.kind === 'model-removed') {
      const scope = resolveSymbolScope('model', change.name, indexes);
      addFact(facts, {
        severity: 'breaking',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.name],
        detail: `Removed model \`${change.name}\`.`,
      });
    } else if (change.kind === 'model-modified') {
      const scope = resolveSymbolScope('model', change.name, indexes);
      const factCount = facts.length;
      for (const fieldChange of change.fieldChanges ?? []) {
        // The spec differ encodes a field's required/optional *direction* in the
        // classification (made-required reads as breaking). Capture it before the
        // severity is capped, since the changelog wording depends on it.
        const madeRequired = fieldChange.classification === 'breaking';
        let detail;
        if (fieldChange.kind === 'field-added') {
          detail = `Added \`${fieldChange.fieldName}\` to \`${change.name}\`.`;
        } else if (fieldChange.kind === 'field-removed') {
          detail = `Removed \`${fieldChange.fieldName}\` from \`${change.name}\`.`;
        } else if (fieldChange.kind === 'field-required-changed') {
          detail = madeRequired
            ? `Made \`${change.name}.${fieldChange.fieldName}\` required.`
            : `Made \`${change.name}.${fieldChange.fieldName}\` optional.`;
        } else if (fieldChange.kind === 'field-type-changed') {
          detail = `Changed the type of \`${change.name}.${fieldChange.fieldName}\`.`;
        } else if (fieldChange.kind === 'field-format-changed') {
          detail = `Changed the format of \`${change.name}.${fieldChange.fieldName}\`.`;
        } else if (fieldChange.kind === 'field-description-changed') {
          detail = `Updated the description of \`${change.name}.${fieldChange.fieldName}\`.`;
        } else {
          detail = `Changed access for \`${change.name}.${fieldChange.fieldName}\`.`;
        }
        addFact(facts, {
          severity: capSeverity(fieldChange.kind, fieldChange.classification),
          ...scopeFields(scope),
          kind: fieldChange.kind,
          symbols: [change.name, fieldChange.fieldName],
          fieldName: fieldChange.fieldName,
          modelName: change.name,
          ...(fieldChange.kind === 'field-required-changed' ? { madeRequired } : {}),
          detail,
        });
      }
      // The model's own description: text only, like a field's.
      if (change.descriptionChanged) {
        addFact(facts, {
          severity: 'fix',
          ...scopeFields(scope),
          kind: 'model-description-changed',
          symbols: [change.name],
          modelName: change.name,
          detail: `Updated the description of \`${change.name}\`.`,
        });
      }
      // Some differ versions can report a modified model without a structured
      // fieldChanges payload. Keep the service represented with a conservative
      // fix fact rather than silently dropping it from release metadata.
      if (facts.length === factCount) {
        addFact(facts, {
          severity: 'fix',
          ...scopeFields(scope),
          kind: change.kind,
          symbols: [change.name],
          detail: `Updated model \`${change.name}\`.`,
        });
      }
    } else if (change.kind === 'enum-added') {
      const scope = resolveSymbolScope('enum', change.name, indexes);
      addFact(facts, {
        severity: 'additive',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.name],
        detail: `Added enum \`${change.name}\`.`,
      });
    } else if (change.kind === 'enum-removed') {
      const scope = resolveSymbolScope('enum', change.name, indexes);
      addFact(facts, {
        severity: 'breaking',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.name],
        detail: `Removed enum \`${change.name}\`.`,
      });
    } else if (change.kind === 'enum-modified') {
      const scope = resolveSymbolScope('enum', change.name, indexes);
      const factCount = facts.length;
      for (const valueChange of change.valueChanges ?? []) {
        let detail;
        if (valueChange.kind === 'value-added') {
          detail = `Added ${enumDisplay(change.name, valueChange.valueName, indexes)} to \`${change.name}\`.`;
        } else if (valueChange.kind === 'value-removed') {
          detail = `Removed ${enumDisplay(change.name, valueChange.valueName, indexes)} from \`${change.name}\`.`;
        } else if (valueChange.kind === 'value-description-changed') {
          detail = `Updated the description of ${enumDisplay(change.name, valueChange.valueName, indexes)} in \`${change.name}\`.`;
        } else {
          detail = `Changed ${enumDisplay(change.name, valueChange.valueName, indexes)} in \`${change.name}\`.`;
        }
        addFact(facts, {
          severity: capSeverity(valueChange.kind, valueChange.classification),
          ...scopeFields(scope),
          kind: valueChange.kind,
          symbols: [change.name, valueChange.valueName],
          enumName: change.name,
          valueName: valueChange.valueName,
          valueDisplay: enumDisplay(change.name, valueChange.valueName, indexes),
          detail,
        });
      }
      // The enum's own description: text only, like a value's.
      if (change.descriptionChanged) {
        addFact(facts, {
          severity: 'fix',
          ...scopeFields(scope),
          kind: 'enum-description-changed',
          symbols: [change.name],
          enumName: change.name,
          detail: `Updated the description of \`${change.name}\`.`,
        });
      }
      if (facts.length === factCount) {
        addFact(facts, {
          severity: 'fix',
          ...scopeFields(scope),
          kind: change.kind,
          symbols: [change.name],
          detail: `Updated enum \`${change.name}\`.`,
        });
      }
    } else if (change.kind === 'service-added') {
      const scope = resolveServiceScope(change.name);
      addFact(facts, {
        severity: 'additive',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.name],
        detail: `Added service \`${change.name}\`.`,
      });
    } else if (change.kind === 'service-removed') {
      const scope = resolveServiceScope(change.name);
      addFact(facts, {
        severity: 'breaking',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.name],
        detail: `Removed service \`${change.name}\`.`,
      });
    } else if (change.kind === 'service-modified') {
      const scope = resolveServiceScope(change.name);
      // `oagen diff` reports a service whose tag description changed as
      // `service-modified` with `descriptionChanged`: text only.
      addFact(facts, {
        severity: 'fix',
        ...scopeFields(scope),
        kind: change.descriptionChanged ? 'service-description-changed' : change.kind,
        symbols: [change.name],
        detail: change.descriptionChanged
          ? `Updated the description of service \`${change.name}\`.`
          : `Updated service \`${change.name}\`.`,
      });
    } else if (change.kind === 'operation-added') {
      const scope = resolveServiceScope(change.serviceName);
      addFact(facts, {
        severity: 'additive',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.serviceName, change.operationName],
        detail: operationDetail(change, indexes, 'Added'),
      });
    } else if (change.kind === 'operation-removed') {
      const scope = resolveServiceScope(change.serviceName);
      addFact(facts, {
        severity: 'breaking',
        ...scopeFields(scope),
        kind: change.kind,
        symbols: [change.serviceName, change.operationName],
        detail: operationDetail(change, indexes, 'Removed'),
      });
    } else if (change.kind === 'operation-modified') {
      const scope = resolveServiceScope(change.serviceName);
      const factCount = facts.length;
      for (const paramChange of change.paramChanges ?? []) {
        // A parameter keeps the classification of the differ. A text change is
        // the exception: it is a fix.
        const severity = capSeverity(paramChange.kind, paramChange.classification);
        const param = `\`${change.serviceName}.${change.operationName}.${paramChange.paramName}\``;
        let detail;
        if (paramChange.kind === 'param-added') detail = `Added parameter ${param}.`;
        else if (paramChange.kind === 'param-removed') detail = `Removed parameter ${param}.`;
        else if (paramChange.kind === 'param-required-changed') detail = `Changed required status for parameter ${param}.`;
        else if (paramChange.kind === 'param-default-changed') detail = `Changed default for parameter ${param}.`;
        else if (paramChange.kind === 'param-description-changed') detail = `Updated the description of parameter ${param}.`;
        else detail = `Changed parameter ${param}.`;
        addFact(facts, {
          severity,
          ...scopeFields(scope),
          kind: paramChange.kind,
          symbols: [change.serviceName, change.operationName, paramChange.paramName],
          detail,
        });
      }
      const opKey = `${change.serviceName}.${change.operationName}`;
      if (change.responseChanged) {
        const oldType = indexes.responseTypeByKey?.old.get(opKey);
        const newType = indexes.responseTypeByKey?.new.get(opKey);
        addFact(facts, {
          severity: capSeverity('response-changed', change.classification),
          ...scopeFields(scope),
          kind: 'response-changed',
          symbols: [change.serviceName, change.operationName],
          detail:
            oldType && newType && oldType !== newType
              ? `Changed response of \`${opKey}\` from \`${oldType}\` to \`${newType}\`.`
              : `Changed response for \`${opKey}\`.`,
        });
      }
      if (change.requestBodyChanged) {
        const oldType = indexes.requestTypeByKey?.old.get(opKey);
        const newType = indexes.requestTypeByKey?.new.get(opKey);
        addFact(facts, {
          severity: capSeverity('request-body-changed', change.classification),
          ...scopeFields(scope),
          kind: 'request-body-changed',
          symbols: [change.serviceName, change.operationName],
          detail:
            oldType && newType && oldType !== newType
              ? `Changed request body of \`${opKey}\` from \`${oldType}\` to \`${newType}\`.`
              : `Changed request body for \`${opKey}\`.`,
        });
      }
      if (change.errorsChanged) {
        addFact(facts, {
          severity: capSeverity('errors-changed', change.classification),
          ...scopeFields(scope),
          kind: 'errors-changed',
          symbols: [change.serviceName, change.operationName],
          detail: operationDetail(change, indexes, 'Changed errors for'),
        });
      }
      for (const [flag, label, kind] of [
        ['httpMethodChanged', 'HTTP method', 'http-method-changed'],
        ['pathChanged', 'path', 'path-changed'],
        ['paginatedChanged', 'pagination contract', 'pagination-changed'],
        ['injectIdempotencyKeyChanged', 'idempotency-key contract', 'idempotency-key-changed'],
      ]) {
        if (!change[flag]) continue;
        addFact(facts, {
          // These alter the generated callable surface and therefore retain the
          // differ's classification instead of receiving the backend-only cap.
          severity: change.classification === 'additive' ? 'additive' : 'breaking',
          ...scopeFields(scope),
          kind,
          symbols: [change.serviceName, change.operationName],
          detail: operationDetail(change, indexes, `Changed ${label} for`),
        });
      }
      // The operation's own summary or description: text only. One fact for
      // the operation, whichever of the two changed.
      if (change.summaryChanged || change.descriptionChanged) {
        addFact(facts, {
          severity: 'fix',
          ...scopeFields(scope),
          kind: 'operation-description-changed',
          symbols: [change.serviceName, change.operationName],
          detail: operationDetail(change, indexes, 'Updated the documentation of'),
        });
      }
      // An operation may be modified only in an SDK-opaque response detail that
      // the differ reports without one of the structured flags above. Recording
      // a fix fact is explicit completeness handling for that legitimate case.
      if (facts.length === factCount) {
        addFact(facts, {
          severity: 'fix',
          ...scopeFields(scope),
          kind: change.kind,
          symbols: [change.serviceName, change.operationName],
          detail: operationDetail(change, indexes, 'Updated'),
        });
      }
    }
  }
  for (const behaviorChange of diffReport.behaviorChanges ?? []) {
    if (!isParamDefaultChange(behaviorChange)) continue;
    const scope = resolveServiceScope(behaviorChange.serviceName);
    const symbol = [behaviorChange.serviceName, behaviorChange.operationName, behaviorChange.paramName]
      .filter(Boolean)
      .join('.');
    addFact(facts, {
      severity: 'breaking',
      ...scopeFields(scope),
      kind: 'param-default-changed',
      symbols: [behaviorChange.serviceName, behaviorChange.operationName, behaviorChange.paramName].filter(Boolean),
      detail: `Changed server default for parameter \`${symbol}\`.`,
    });
  }
  return facts;
}

// Pair a removed callable with an added one under the same owner into a
// rename, so the changelog reads "renamed X to Y" instead of a bare removal
// plus an unrelated-looking addition. Mirrors pairRemoveAddRows in
// sdk-compat-pr-comment.mjs: only pair member symbols (owner.member), and only
// when an owner has exactly one logical removal and one logical addition, to
// avoid guessing among multiple candidates. Returns a Map of every removed
// symbol → { from, to } display representatives.
function renamesFromCompat(compatReport) {
  // Some SDKs emit a coroutine/async member variant alongside the base method
  // (e.g. Kotlin's `fooSuspend`). Collapse them to a single logical member so
  // one rename isn't counted as multiple removals/additions.
  const VARIANT_SUFFIX = /Suspend$/;
  const index = (map, symbol) => {
    const dot = symbol.lastIndexOf('.');
    if (dot === -1) return;
    const owner = symbol.slice(0, dot).replace(/_/g, '').toLowerCase();
    const member = symbol.slice(dot + 1);
    const base = member.replace(VARIANT_SUFFIX, '').toLowerCase();
    if (!map.has(owner)) map.set(owner, { bases: new Set(), symbols: [], rep: null });
    const entry = map.get(owner);
    entry.bases.add(base);
    entry.symbols.push(symbol);
    // Prefer the variant without the suffix as the display representative.
    if (entry.rep === null || !VARIANT_SUFFIX.test(member)) entry.rep = symbol;
  };

  const removedByOwner = new Map();
  const addedByOwner = new Map();
  for (const change of compatReport?.changes ?? []) {
    if (change.category === 'symbol_removed') index(removedByOwner, String(change.symbol ?? ''));
    else if (change.category === 'symbol_added') index(addedByOwner, String(change.symbol ?? ''));
  }

  const renames = new Map();
  for (const [owner, removed] of removedByOwner) {
    const added = addedByOwner.get(owner);
    if (removed.bases.size !== 1 || added?.bases.size !== 1) continue;
    for (const symbol of removed.symbols) renames.set(symbol, { from: removed.rep, to: added.rep });
  }
  return renames;
}

// Compat categories the tool may flag breaking that are still backend API
// changes under our policy: a field's type, an enum member value, a method's
// return type, or a default moving. Only call-signature and whole-type changes
// stay breaking.
const NON_BREAKING_COMPAT_CATEGORIES = new Set([
  'field_type_changed',
  'enum_member_value_changed',
  'return_type_changed',
  'default_value_changed',
]);

// `parameter_type_narrowed` is direction-blind: the compat tool emits it for any
// parameter type change, so a *widened* type arrives flagged breaking even though
// every existing call still compiles (`code: str` → `str | None`, or a request
// union gaining a variant). Split both sides into union members and compare —
// old ⊆ new is a widening. Only a genuine narrowing changes how callers call.
//
// Nullability is spelled differently per emitter, so normalize the common forms
// to a `null` member first: `T | None` (Python), `T?` (Kotlin/Swift/C#),
// `?T` (PHP), `T | null`, `Optional[T]`. An unrecognized spelling simply fails to
// match and the change stays breaking — this must never silently drop a real one.
function unionMembers(type) {
  const normalized = String(type ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^Optional\[(.+)\]$/, '$1 | None');
  if (!normalized) return null;
  const members = normalized
    .split('|')
    .map((member) => member.trim())
    .filter(Boolean)
    .map((member) => {
      // `?T` / `T?` are the same statement as a `null` union member.
      if (member.startsWith('?')) return [member.slice(1).trim(), 'null'];
      if (member.endsWith('?')) return [member.slice(0, -1).trim(), 'null'];
      return [member === 'None' ? 'null' : member];
    })
    .flat();
  return members.length > 0 ? new Set(members) : null;
}

function parameterTypeWidened(change) {
  const oldMembers = unionMembers(change?.old?.type);
  const newMembers = unionMembers(change?.new?.type);
  if (!oldMembers || !newMembers) return false;
  // Every member callers could already pass must still be accepted.
  return [...oldMembers].every((member) => newMembers.has(member));
}

// A parameter that turns optional gains a default, and every emitter sorts
// defaulted parameters after required ones — so a single widening reshuffles the
// whole signature. The compat tool reports each displaced parameter as its own
// order-sensitive position change, all flagged breaking, so one required →
// optional flip in the spec arrives as several "argument arrangement changed"
// entries. Under our policy that flip is widening, and so is the reshuffle it
// forces. Recognize the exact rotation: each widened parameter moves back, and
// every other parameter shifts forward by the number of widened parameters that
// jumped over it. A move that arithmetic cannot explain is a real reorder, and
// then every move on that symbol stays breaking — the signature changed for some
// other reason too and the rotation model no longer describes it.
const ORDER_SENSITIVE_POSITION_CATEGORIES = new Set([
  'parameter_position_changed_order_sensitive',
  'constructor_position_changed_order_sensitive',
]);

function paramName(change) {
  return String(change?.old?.parameter ?? change?.new?.parameter ?? '');
}

// Collect the position changes explainable as defaulting fallout, keyed by
// change identity so `compatChangeIsBreaking` can test membership.
function defaultingReorders(changes) {
  const bySymbol = new Map();
  for (const change of changes) {
    const symbol = String(change?.symbol ?? '');
    const category = String(change?.category ?? '');
    if (!symbol) continue;
    const entry = bySymbol.get(symbol) ?? { widened: new Set(), moves: [] };
    if (category === 'parameter_type_narrowed' && parameterTypeWidened(change)) {
      entry.widened.add(paramName(change));
    } else if (ORDER_SENSITIVE_POSITION_CATEGORIES.has(category)) {
      entry.moves.push(change);
    }
    bySymbol.set(symbol, entry);
  }

  const forgiven = new Set();
  for (const { widened, moves } of bySymbol.values()) {
    if (moves.length === 0) continue;
    const positions = moves.map((change) => ({
      change,
      name: paramName(change),
      from: Number(change?.old?.position),
      to: Number(change?.new?.position),
    }));
    if (positions.some(({ from, to }) => !Number.isInteger(from) || !Number.isInteger(to))) continue;
    // Only widened parameters moving back can push anything forward.
    const pushers = positions.filter(({ name, from, to }) => widened.has(name) && to > from);
    if (pushers.length === 0) continue;
    const explains = ({ name, from, to }) => {
      if (widened.has(name)) return to > from;
      const jumpedOver = pushers.filter((pusher) => pusher.from < from && pusher.to >= from).length;
      return to === from - jumpedOver;
    };
    if (positions.every(explains)) for (const { change } of positions) forgiven.add(change);
  }
  return forgiven;
}

// The same fan-out from the other direction: inserting a defaulted parameter
// ahead of existing ones (`parameter_added_non_terminal_optional`, itself only
// soft-risk) shifts every later parameter back one slot, and the compat tool
// reports each shift as its own order-sensitive position change flagged
// breaking. A caller may omit any defaulted argument and the existing arguments
// keep their relative order, so every existing call still compiles — under our
// policy the insertion is widening and so are the shifts it forces (workos-ios
// #28: `requestOptions` moved from position 3 to 4 on five Pipes methods).
//
// Recognize the exact displacement: each moved parameter's new position must be
// its old position plus the number of inserted parameters now ahead of it. That
// arithmetic needs the insertion's `new.position`; a report without one cannot
// be placed and nothing on that symbol is forgiven. Merely counting insertions
// is unsound — a parameter hopping over an unmoved neighbor while an insertion
// pads the distance looks identical to a pure shift, because the report never
// lists the unmoved parameter (the exhaustive test in
// sdk-release-metadata.spec.mjs pins this). A move the arithmetic cannot explain
// is a real reorder, and then every move on that symbol stays breaking. An
// insertion and a required → optional flip on the same symbol in one regen are
// judged by each model alone; such a mixed signature stays breaking.
const NON_TERMINAL_INSERTION_CATEGORIES = new Set(['parameter_added_non_terminal_optional']);

function positionOf(value) {
  if (value === null || value === undefined || value === '') return NaN;
  return Number(value);
}

function insertionShifts(changes) {
  const bySymbol = new Map();
  for (const change of changes) {
    const symbol = String(change?.symbol ?? '');
    const category = String(change?.category ?? '');
    if (!symbol) continue;
    const entry = bySymbol.get(symbol) ?? { inserted: [], unplaced: false, moves: [] };
    if (NON_TERMINAL_INSERTION_CATEGORIES.has(category)) {
      const position = positionOf(change?.new?.position);
      if (Number.isInteger(position)) entry.inserted.push(position);
      else entry.unplaced = true;
    } else if (ORDER_SENSITIVE_POSITION_CATEGORIES.has(category)) {
      entry.moves.push(change);
    }
    bySymbol.set(symbol, entry);
  }

  const forgiven = new Set();
  for (const { inserted, unplaced, moves } of bySymbol.values()) {
    if (unplaced || inserted.length === 0 || moves.length === 0) continue;
    const positions = moves.map((change) => ({
      change,
      from: positionOf(change?.old?.position),
      to: positionOf(change?.new?.position),
    }));
    if (positions.some(({ from, to }) => !Number.isInteger(from) || !Number.isInteger(to))) continue;
    const explains = ({ from, to }) => to === from + inserted.filter((position) => position < to).length;
    if (positions.every(explains)) for (const { change } of positions) forgiven.add(change);
  }
  return forgiven;
}

// A type the compat tool itself reports as renamed into a structural superset is
// not a call-shape change: every field access and method call on the new type
// still resolves, and Python/Ruby additionally emit `Old = New` aliases so the
// old name keeps working outright. The tool only states this in `remediation`
// prose (machine-generated from a fixed template — there is no structured
// `renamedTo` field yet), so match the template conservatively; anything else
// stays breaking. Replace this with the structured field once oagen exposes one.
const SUPERSET_RENAME_REMEDIATION = /appears to have been renamed to|Owned by renamed symbol/;

// Decide whether a breaking-severity compat change is breaking under our policy.
// `symbol_removed`/`symbol_renamed` carry no kind, so split owner from member and
// consult the IR: a member of a model/enum is a property (field rename/removal —
// not breaking); a whole type/service or a service/client member is call surface.
function compatChangeIsBreaking(change, indexes, forgivenReorders) {
  const category = String(change.category ?? '');
  if (NON_BREAKING_COMPAT_CATEGORIES.has(category)) return false;
  if (category === 'parameter_type_narrowed' && parameterTypeWidened(change)) return false;
  if (ORDER_SENSITIVE_POSITION_CATEGORIES.has(category) && forgivenReorders?.has(change)) return false;
  if (category === 'symbol_removed' || category === 'symbol_renamed') {
    if (SUPERSET_RENAME_REMEDIATION.test(String(change.remediation ?? ''))) return false;
    const symbol = String(change.symbol ?? '');
    const dot = symbol.lastIndexOf('.');
    if (dot === -1) return true; // whole type/service removed or renamed
    const owner = symbol.slice(0, dot).replace(/^Async(?=[A-Z])/, '');
    if (indexes?.serviceNames?.has(owner) || owner === 'Client') return true;
    if (indexes?.typeNames?.has(owner)) return false;
    // Emitters name inline enums `<Model><Field>Literal`; the IR only knows the
    // undecorated enum, so without this the owner looks unknown and a dropped
    // enum member (`…ConnectionTypeLiteral.DiscordOAuth`) falls through to the
    // conservative branch as breaking — the same decoration problem the `Async`
    // prefix strip above solves.
    if (owner.endsWith('Literal') && indexes?.typeNames?.has(owner.slice(0, -'Literal'.length))) return false;
    return true; // unknown owner — preserve breaking rather than drop a real removal
  }
  return true;
}

// Resolve a compat-report symbol root to a changelog scope. Precedence: an
// explicit service override/rule, then a root that IS a known IR service whose
// snake_case is a registered scope (`AdminPortal` → `admin_portal`), then name
// rules, then IR ownership — first real models/enums, then the synthesized
// per-operation parameter names buildIndexes derives (`TokenQuery` from
// `SSO.token`; `ListEventsParams` from the policy-resolved `Events.list_events`
// when --resolved-ops is supplied). Only symbols invisible to all of those fall
// back to `sdk`.
// The client class per emitter: `Client`, `WorkOS` (Go, PHP, Ruby, .NET) and
// `WorkOSClient` (Python, Kotlin, Rust). Python's `Async` prefix is stripped
// before the root is read.
const CLIENT_ROOTS = new Set(['Client', 'WorkOS', 'WorkOSClient']);

function toPascalCase(value) {
  return String(value)
    .replace(/[_-]+([A-Za-z0-9])/g, (_, c) => c.toUpperCase())
    .replace(/^[a-z]/, (c) => c.toUpperCase());
}

// A member of the client class is a service accessor (`WorkOS.protectedResources`,
// `WorkOSClient.pipes_provider`), so an added or removed accessor belongs to
// the scope of the service it exposes. The merged multi-language report in
// validate-sdks.yml carries no changed files, so only the name can place it.
// A member that names no service (`Client.create_token`) returns null and the
// caller keeps the `client` scope.
function resolveClientMemberScope(member, indexes) {
  if (!member) return null;
  const serviceName = toPascalCase(member);
  const service = resolveServiceScope(serviceName);
  if (service.scope !== toSnakeCase(serviceName) || docsUrlForScope(service.scope, indexes)) {
    return { scope: service.scope, source: `client_${service.source}`, candidates: [service.scope] };
  }
  const nameScope = scopeFromName(serviceName);
  if (nameScope !== 'sdk') return { scope: nameScope, source: 'client_name', candidates: [nameScope] };
  return null;
}

function resolveCompatScope(root, indexes, member = '') {
  if (CLIENT_ROOTS.has(root)) {
    return resolveClientMemberScope(member, indexes) ?? { scope: 'client', source: 'client', candidates: ['client'] };
  }
  const serviceScope = resolveServiceScope(root);
  if (serviceScope.scope !== toSnakeCase(root)) {
    return { scope: serviceScope.scope, source: serviceScope.source, candidates: [serviceScope.scope] };
  }
  if (indexes?.serviceNames?.has(root) && docsUrlForScope(serviceScope.scope, indexes)) {
    return { scope: serviceScope.scope, source: 'service_name', candidates: [serviceScope.scope] };
  }
  const nameScope = scopeFromName(root);
  if (nameScope !== 'sdk') return { scope: nameScope, source: 'name', candidates: [nameScope] };
  const irRefs = [
    ...(indexes?.symbolScopes?.get(`model:${root}`) ?? []),
    ...(indexes?.symbolScopes?.get(`enum:${root}`) ?? []),
  ];
  const irCandidates = sortStable(unique(irRefs.length > 0 ? irRefs : [...(indexes?.syntheticSymbolScopes?.get(root) ?? [])]));
  if (irCandidates.length === 1) return { scope: irCandidates[0], source: 'ir', candidates: irCandidates };
  if (irCandidates.length > 1) return { scope: irCandidates[0], source: 'ir_ambiguous', candidates: irCandidates };
  return { scope: 'sdk', source: 'unresolved', candidates: [] };
}

export function factsFromCompat(compatReport, _existingFacts, indexes) {
  const facts = [];
  const seen = new Set();
  const renames = renamesFromCompat(compatReport);
  const changes = compatReport?.changes ?? [];
  const forgivenReorders = new Set([...defaultingReorders(changes), ...insertionShifts(changes)]);

  // Every breaking compat change becomes its own fact. groupFacts merges a
  // scope's facts under one entry with a bullet per change, so a wide batch
  // still reads as one changelog heading while every affected symbol is named.
  // The former one-fact-per-scope dedup kept whichever change happened to sort
  // first and dropped the rest — in workos-ios #28 the survivor was a
  // `requestOptions` shift that was not a source break, while the two methods
  // whose arguments really were reordered never appeared in the PR at all. A
  // breaking spec-diff fact for the scope used to suppress its compat facts the
  // same way; the group now carries both (`_existingFacts` is kept for call
  // compatibility only).
  //
  // Only mirrors of a change already recorded are skipped: Python's `Async*`
  // client re-reports every sync change under a decorated symbol, and Kotlin's
  // `*Suspend` variant pairs with its base method in renamesFromCompat. Sort
  // the sync symbol first so it is the one that reads out.
  const isAsync = (change) => (/^Async(?=[A-Z])/.test(String(change.symbol ?? '')) ? 1 : 0);
  const breakingChanges = changes
    .filter((change) => change.severity === 'breaking' && compatChangeIsBreaking(change, indexes, forgivenReorders))
    .sort((a, b) => isAsync(a) - isAsync(b));

  for (const change of breakingChanges) {
    const symbol = String(change.symbol ?? '');
    // Strip the Python async-client prefix (`AsyncPipes` → `Pipes`) so async
    // surface symbols resolve to the same scope as, and dedup against, their
    // sync counterparts. The mirror decorates the symbol wherever it appears —
    // the change's own symbol, a removed symbol naming itself in `old`, both
    // ends of a rename — so the identity key strips the prefix from every string.
    const undecorated = symbol.replace(/^Async(?=[A-Z])/, '');
    const renamed = renames.get(symbol);
    const undecorate = (json) => json.replace(/"Async(?=[A-Z])/g, '"');
    const key = undecorate(
      renamed
        ? JSON.stringify(['rename', renamed.from, renamed.to])
        : JSON.stringify([change.category ?? '', undecorated, change.old ?? null, change.new ?? null]),
    );
    if (seen.has(key)) continue;
    seen.add(key);

    const [root, member = ''] = undecorated.split('.');
    const resolution = resolveCompatScope(root, indexes, member);
    addFact(facts, {
      severity: 'breaking',
      scope: resolution.scope,
      scope_source: `compat_${resolution.source}`,
      scope_candidates: resolution.candidates.length > 0 ? resolution.candidates : [resolution.scope],
      kind: renamed ? 'sdk-surface-renamed' : 'sdk-surface-breaking',
      symbols: renamed ? [renamed.from, renamed.to] : [change.symbol],
      detail: renamed
        ? `SDK surface change: \`${renamed.from}\` was renamed to \`${renamed.to}\`.`
        : `SDK surface change: ${change.message ?? change.symbol}.`,
    });
  }
  return facts;
}

function manifestRoutes(manifest) {
  return new Set(
    Object.keys(manifest?.operations ?? {}).map((route) => {
      const space = route.indexOf(' ');
      return routeIdentity(route.slice(0, space), route.slice(space + 1));
    }),
  );
}

// Operations the SDK gains in this generation that the spec diff does not
// already announce.
//
// The spec diff opens at the SDK's `.last-synced-sha`, and that marker is
// SDK-wide: every batch advances it, including a scoped one that left some
// services ungenerated. A service staged in a later batch can therefore have
// every one of its operations on the far side of the marker (or, when both
// batches run on the same spec, an empty diff), and a new service is purely
// additive, so the compat report contributes nothing either. Its release notes
// would be blank.
//
// The SDK's `.oagen-manifest.json` records each operation it holds, keyed by
// route, and a scoped run keeps the unselected services' records. So a route
// only the regenerated manifest has is new to this SDK whenever it reached the
// spec. Routes the spec diff reports, alone or as part of an added service,
// are left to that fact.
//
// No facts without a record of what the SDK held (no committed manifest, or
// one predating the `operations` map), or across a manifest format change,
// where every key would read as new.
export function factsFromSdkManifest(manifestBefore, manifestAfter, specFacts, indexes) {
  const facts = [];
  const held = manifestRoutes(manifestBefore);
  if (held.size === 0 || manifestBefore.version !== manifestAfter?.version) return facts;

  const announcedRoutes = new Set();
  const addedServices = new Set();
  for (const fact of specFacts) {
    if (fact.kind === 'service-added') addedServices.add(fact.symbols[0]);
    if (fact.kind !== 'operation-added') continue;
    const operation = indexes?.operationByKey?.get(`${fact.symbols[0]}.${fact.symbols[1]}`);
    if (operation) announcedRoutes.add(routeIdentity(operation.httpMethod, operation.path));
  }

  for (const route of sortStable([...manifestRoutes(manifestAfter)])) {
    if (held.has(route) || announcedRoutes.has(route)) continue;
    // A route the spec does not define has no service to file it under.
    const owner = indexes?.operationByRoute?.get(route);
    if (!owner || addedServices.has(owner.serviceName)) continue;
    const resolution = resolveServiceScope(owner.mountedService);
    addFact(facts, {
      severity: 'additive',
      scope: resolution.scope,
      scope_source: `manifest_${resolution.source}`,
      scope_candidates: resolution.candidates,
      kind: 'operation-added',
      symbols: [owner.serviceName, owner.operationName],
      detail: `Added endpoint \`${String(owner.httpMethod).toUpperCase()} ${owner.path}\`.`,
    });
  }
  return facts;
}

// The surface a public-client SDK holds, read from its manifests. `oagen
// generate --public-client` writes only the operations marked x-public-client
// and the models and enums they reach, and the regenerated manifest records
// that surface (`publicClient: true`, `operations` by route, `files` by path).
// The committed manifest, when it records a public client too, says what the
// SDK held before: an operation the SDK loses in this generation is in that
// one only, and its removal is a break the SDK's users see. Null for a
// full-surface SDK, whose facts need no limit.
function publicClientSurface(manifestBefore, manifestAfter, indexes) {
  if (manifestAfter?.publicClient !== true) return null;
  const manifests = [manifestAfter];
  if (manifestBefore?.publicClient === true) manifests.push(manifestBefore);
  const routes = new Set();
  const services = new Set();
  const files = new Set();
  for (const manifest of manifests) {
    for (const route of manifestRoutes(manifest)) {
      routes.add(route);
      const owner = indexes?.operationByRoute?.get(route);
      if (owner?.serviceName) services.add(owner.serviceName);
    }
    for (const file of manifest.files ?? []) {
      files.add(
        String(file)
          .split('/')
          .pop()
          .replace(/\.[^.]+$/, '')
          .toLowerCase(),
      );
    }
  }
  return { routes, services, files };
}

// Whether the surface holds an operation named by its IR service and
// operation names. Null when neither IR names the operation, so the caller
// can keep a fact it cannot place rather than drop a real change.
function surfaceHoldsOperation(surface, serviceName, operationName, indexes) {
  const operation = indexes?.operationByKey?.get(`${serviceName}.${operationName}`);
  if (!operation) return null;
  if (!operation.httpMethod || !operation.path) return true;
  return surface.routes.has(routeIdentity(operation.httpMethod, operation.path));
}

// Whether the surface writes a file of this model or enum name. Compared
// without case because the emitters restyle acronyms per language (`MFA` →
// `Mfa`), and the `<Name>PublicClient` copy the narrowing makes of a request
// model a response also uses counts for the original name.
function surfaceHoldsSymbol(surface, name) {
  if (!name || surface.files.size === 0) return true;
  const lower = String(name).toLowerCase();
  return surface.files.has(lower) || surface.files.has(`${lower}publicclient`);
}

// Facts a public-client SDK can carry. The spec diff covers the whole spec,
// but the SDK holds a slice of it, so a change to an operation the SDK never
// generated must not reach its changelog or decide its version bump.
//
// A fact on a model, an enum, a field or an enum value is kept when the SDK
// writes a file of that name (before or after this generation). A fact on a
// service is kept when a held route belongs to it. A fact on an operation
// (operation-*, response, request body, errors, parameters) is kept when its
// route is held. A fact whose operation neither IR names is kept, so an
// unknown shape never silences a real change. Webhook and callback facts are
// outside a public client's surface. A full-surface SDK's facts are returned
// unchanged.
export function factsHeldBySdk(facts, manifestBefore, manifestAfter, indexes) {
  const surface = publicClientSurface(manifestBefore, manifestAfter, indexes);
  if (!surface) return facts;
  return facts.filter((fact) => {
    const kind = String(fact.kind ?? '');
    const [first, second] = fact.symbols ?? [];
    if (kind.startsWith('webhook-') || kind.startsWith('callback-')) return false;
    if (fact.modelName || fact.enumName) return surfaceHoldsSymbol(surface, fact.modelName ?? fact.enumName);
    if (kind.startsWith('model-') || kind.startsWith('enum-') || kind.startsWith('value-')) {
      return surfaceHoldsSymbol(surface, first);
    }
    if (kind.startsWith('service-')) return surface.services.size === 0 || surface.services.has(first);
    if (second) {
      const held = surfaceHoldsOperation(surface, first, second, indexes);
      if (held !== null) return held;
    }
    return true;
  });
}

// The `oagen diff` behavior changes (server-default flips) a public-client SDK
// can carry. generate-prs.yml renders these into forced major-bump lines on
// its own, outside the facts above, so they need the same limit: a flip on an
// operation the SDK never generated is not its break. A change that names no
// operation, or one neither IR names, is kept. A full-surface SDK's changes
// are returned unchanged.
export function behaviorChangesHeldBySdk(behaviorChanges, manifestBefore, manifestAfter, indexes) {
  const surface = publicClientSurface(manifestBefore, manifestAfter, indexes);
  if (!surface) return behaviorChanges;
  return behaviorChanges.filter((change) => {
    if (!change?.serviceName || !change?.operationName) return true;
    return surfaceHoldsOperation(surface, change.serviceName, change.operationName, indexes) ?? true;
  });
}

export function groupFacts(facts) {
  const groups = new Map();
  for (const fact of facts) {
    const key = `${fact.scope}:${fact.severity}`;
    const group = groups.get(key) ?? {
      scope: fact.scope,
      severity: fact.severity,
      prefix: severityToPrefix(fact.severity),
      facts: [],
      symbols: new Set(),
      scopeSources: new Set(),
      scopeCandidates: new Set(),
    };
    group.facts.push(fact);
    for (const symbol of fact.symbols ?? []) group.symbols.add(symbol);
    if (fact.scope_source) group.scopeSources.add(fact.scope_source);
    for (const candidate of fact.scope_candidates ?? []) group.scopeCandidates.add(candidate);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => {
    const severityRank = { breaking: 0, additive: 1, fix: 2 };
    return (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9) || a.scope.localeCompare(b.scope);
  });
}

// A summary names no more than this number of enum values. It gives a count
// for a larger number.
const MAX_SUMMARY_VALUES = 3;

function joinList(items) {
  if (items.length <= 2) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

// The summary of a group that only adds enum values. It names the values and
// the enum, because "Add SSO API surface" for three new values of one enum
// reads as a new API. The scope label names the enums when there are two or
// more. Null when a fact does not name its enum or its value.
function summaryForAddedValues(facts, label) {
  if (facts.some((fact) => !fact.enumName || !fact.valueDisplay)) return null;
  const values = unique(facts.map((fact) => fact.valueDisplay));
  const enums = unique(facts.map((fact) => fact.enumName));
  const what = values.length <= MAX_SUMMARY_VALUES ? joinList(values) : `${values.length} values`;
  const where = enums.length === 1 ? code(enums[0]) : `${label} enums`;
  return `Add ${what} to ${where}`;
}

function summaryForGroup(group) {
  const facts = group.facts;
  const label = labelForScope(group.scope);
  const kinds = new Set(facts.map((fact) => fact.kind));

  const commonField = facts.length > 1 && facts.every((fact) => fact.fieldName === facts[0].fieldName) ? facts[0].fieldName : null;
  if (commonField && kinds.size === 1 && kinds.has('field-added')) return `Add ${code(commonField)} to ${label} models`;
  if (commonField && kinds.size === 1 && kinds.has('field-required-changed')) {
    // Only collapse to a single required/optional summary when every fact moves
    // the same way. A mixed group (required in one model, optional in another)
    // falls through to the generic summary rather than misreporting one direction.
    if (facts.every((fact) => fact.madeRequired)) return `Make ${code(commonField)} required in ${label} models`;
    if (facts.every((fact) => !fact.madeRequired)) return `Make ${code(commonField)} optional in ${label} models`;
  }

  if (facts.length === 1) {
    return facts[0].detail
      .replace(/\.$/, '')
      .replace(/^Added /, 'Add ')
      .replace(/^Removed /, 'Remove ')
      .replace(/^Made /, 'Make ')
      .replace(/^Changed /, 'Change ')
      .replace(/^Updated /, 'Update ');
  }

  // Several facts, each about text only: say so, in place of "API surface".
  if (facts.every((fact) => TEXT_FACT_KINDS.has(fact.kind))) return `Update ${label} documentation`;

  const removedOnly = facts.every((fact) => ['model-removed', 'enum-removed', 'value-removed', 'field-removed'].includes(fact.kind));
  if (removedOnly) return `Remove ${label} API surface`;

  const addedOnly = facts.every((fact) =>
    ['model-added', 'enum-added', 'value-added', 'field-added', 'operation-added', 'service-added'].includes(fact.kind),
  );
  if (addedOnly) {
    const hasOperation = kinds.has('operation-added');
    const hasModel = kinds.has('model-added');
    if (hasOperation && hasModel) return `Add ${label} operations and models`;
    if (kinds.size === 1 && kinds.has('value-added')) {
      const valuesSummary = summaryForAddedValues(facts, label);
      if (valuesSummary) return valuesSummary;
    }
    return `Add ${label} API surface`;
  }

  return group.severity === 'breaking' ? `Change ${label} API surface` : `Update ${label} API surface`;
}

function descriptionForGroup(group) {
  const facts = group.facts;
  const label = labelForScope(group.scope);
  const kinds = new Set(facts.map((fact) => fact.kind));
  const commonField = facts.length > 1 && facts.every((fact) => fact.fieldName === facts[0].fieldName) ? facts[0].fieldName : null;

  if (commonField && kinds.size === 1 && kinds.has('field-added')) {
    return `- Added ${code(commonField)} to ${label} models.`;
  }
  if (commonField && kinds.size === 1 && kinds.has('field-required-changed')) {
    // Mixed directions fall through to the per-fact list below; only collapse
    // to one line when every fact moves the same way.
    if (facts.every((fact) => fact.madeRequired)) return `- Made ${code(commonField)} required in ${label} models.`;
    if (facts.every((fact) => !fact.madeRequired)) return `- Made ${code(commonField)} optional in ${label} models.`;
  }

  return facts.map((fact) => `- ${fact.detail}`).join('\n');
}

function assignFilePaths(entries, changedFiles) {
  const claimed = new Set();
  for (const file of changedFiles) {
    const fileScope = scopeFromFile(file);
    const normalizedFile = normalize(file);
    let best = null;
    for (const entry of entries) {
      const symbolScore = entry.symbols.reduce((score, symbol) => {
        const normalizedSymbol = normalize(symbol);
        return normalizedSymbol && normalizedFile.includes(normalizedSymbol) ? score + 10 : score;
      }, 0);
      const scopeScore = fileScope !== 'sdk' && entry.scope === fileScope ? 2 : 0;
      if (symbolScore === 0 && scopeScore === 0) continue;
      const severityScore = entry.prefix === 'feat!' ? 2 : entry.prefix === 'feat' ? 1 : 0;
      const score = symbolScore + scopeScore + severityScore;
      if (!best || score > best.score) best = { entry, score };
    }

    if (best && !claimed.has(file)) {
      best.entry.file_paths.push(file);
      claimed.add(file);
    }
  }
}

export function entriesFromGroups(groups, changedFiles, indexes) {
  const entries = groups.map((group) => ({
    prefix: group.prefix,
    scope: group.scope,
    docs_url: docsUrlForScope(group.scope, indexes),
    severity: group.severity,
    summary: summaryForGroup(group),
    description: descriptionForGroup(group),
    file_paths: [],
    symbols: unique([...group.symbols]),
    scope_sources: unique([...group.scopeSources]),
    scope_candidates: unique([...group.scopeCandidates]),
    changes: group.facts.map((fact) => ({
      severity: fact.severity,
      kind: fact.kind,
      detail: fact.detail,
      scope_source: fact.scope_source,
      scope_candidates: fact.scope_candidates,
    })),
  }));
  assignFilePaths(entries, changedFiles);
  return entries;
}

function scopeValidationIssues(entries) {
  return entries.flatMap((entry) => {
    const issues = [];
    if (entry.scope === 'sdk') {
      const symbols = (entry.symbols ?? []).length > 0 ? ` (unmapped symbols: ${entry.symbols.join(', ')})` : '';
      issues.push(`entry "${entry.summary}" resolved to fallback scope "sdk"${symbols}`);
    }
    if (!entry.docs_url) {
      issues.push(`entry "${entry.summary}" has no docs_url for scope "${entry.scope}"`);
    }
    return issues;
  });
}

function scopeValidationWarnings(entries) {
  return entries.flatMap((entry) => {
    const candidates = entry.scope_candidates ?? [];
    if (candidates.length > 0 && !candidates.includes(entry.scope)) {
      return [
        `entry "${entry.summary}" uses scope "${entry.scope}" from ${entry.scope_sources.join(', ')}, while IR candidates are ${candidates
          .map((candidate) => `"${candidate}"`)
          .join(', ')}`,
      ];
    }
    if (entry.scope_sources?.some((source) => source.endsWith('ir_ambiguous'))) {
      return [`entry "${entry.summary}" has ambiguous IR scope candidates: ${candidates.join(', ')}`];
    }
    return [];
  });
}

function reportScopeValidation(entries, args) {
  const issues = scopeValidationIssues(entries);
  const warnings = scopeValidationWarnings(entries);

  if (issues.length > 0 && args['strict-scopes']) {
    throw new Error(`Changelog scope validation failed:\n- ${issues.join('\n- ')}`);
  }

  const prefix = process.env.GITHUB_ACTIONS ? '::warning::' : 'warning: ';
  for (const warning of warnings) process.stderr.write(`${prefix}${warning}\n`);
  for (const issue of issues) process.stderr.write(`${prefix}${issue}\n`);
}

function markdownScope(entry) {
  return entry.docs_url ? `[${entry.scope}](${entry.docs_url})` : entry.scope;
}

function entryDetailLines(entry) {
  const details = String(entry.description ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/\.$/, ''))
    .map((line) => line.replace(/^[-*]\s+/, '    * '));
  if (details.length === 0 && entry.summary) details.push(`    * ${String(entry.summary).replace(/\.$/, '')}`);
  return details;
}

// Render a section's entries as scope headings, collapsing every entry that
// shares a scope (e.g. several spec commits each touching Pipes or Webhooks)
// under a single `* **[scope]**:` heading instead of repeating it. Headings keep
// first-seen order; identical detail lines within a scope are de-duped so a
// merged heading never lists the same change twice.
function renderScopeGroup(sectionEntries) {
  const order = [];
  const groups = new Map();
  for (const entry of sectionEntries) {
    let group = groups.get(entry.scope);
    if (!group) {
      group = { label: markdownScope(entry), seen: new Set(), details: [] };
      groups.set(entry.scope, group);
      order.push(entry.scope);
    }
    for (const line of entryDetailLines(entry)) {
      if (group.seen.has(line)) continue;
      group.seen.add(line);
      group.details.push(line);
    }
  }
  return order.flatMap((scope) => {
    const group = groups.get(scope);
    return [`  * **${group.label}**:`, ...group.details];
  });
}

function rollupForEntries(entries) {
  if (entries.some((entry) => entry.prefix === 'feat!')) return { type: 'feat', bang: '!' };
  if (entries.some((entry) => entry.prefix === 'feat')) return { type: 'feat', bang: '' };
  return { type: 'fix', bang: '' };
}

export function renderChangelogMarkdown(entries, args) {
  const lines = [];
  const rollup = rollupForEntries(entries);
  const count = entries.length;
  const summary = count === 1 ? 'regenerate from spec (1 change)' : `regenerate from spec (${count} changes)`;

  if (args['pr-number'] || args['pr-url']) {
    const prNumber = args['pr-number'] ?? '';
    const prUrl = args['pr-url'] ?? '';
    const prRef = prNumber && prUrl ? `[#${prNumber}](${prUrl})` : prNumber ? `#${prNumber}` : prUrl;
    lines.push(`* ${prRef} ${rollup.type}(generated)${rollup.bang}: ${summary}`);
    lines.push('');
  }

  const sections = [
    ['feat!', '**⚠️ Breaking**'],
    ['feat', '**Features**'],
    ['fix', '**Fixes**'],
  ];
  for (const [prefix, heading] of sections) {
    const sectionEntries = entries.filter((entry) => entry.prefix === prefix);
    if (sectionEntries.length === 0) continue;
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
    lines.push(`  ${heading}`);
    lines.push(...renderScopeGroup(sectionEntries));
  }

  return `${lines.join('\n')}\n`;
}

// Only run the CLI when invoked directly, so the helpers above
// (publicScopeFromService, renderChangelogMarkdown) can be imported — e.g. by
// render-changelog-preview.mjs — without executing the CLI.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }
  args = prepareSpecInputs(args);
  args = prepareCompatInputs(args);

  try {
    const diffReport = readJson(args['diff-report'], { changes: [], behaviorChanges: [], summary: {} });
    const oldIr = readJson(args['old-ir'], null);
    const newIr = readJson(args['new-ir'], null);
    const compatReport = readJson(args['compat-report'], { changes: [] });
    const resolvedOperations = readJson(args['resolved-ops'], []);
    const changedFiles = changedFilesFromArgs(args);

    const tagDocUrls = readTagDocUrls(args.spec ?? args._specPath);
    const indexes = buildIndexes([oldIr, newIr], { resolvedOperations, tagDocUrls });
    const manifestBefore = readJson(args['sdk-manifest-before'], null);
    const manifestAfter = readJson(args['sdk-manifest-after'], null);
    // A public-client SDK holds a slice of the spec; the diff covers all of it.
    const specFacts = factsHeldBySdk(factsFromDiff(diffReport, indexes), manifestBefore, manifestAfter, indexes);
    const compatFacts = factsFromCompat(compatReport, specFacts, indexes);
    const manifestFacts = factsFromSdkManifest(manifestBefore, manifestAfter, specFacts, indexes);
    // Scope the changelog to the batch's staged services (when given), so the
    // title/notes never describe an out-of-scope change that drifted into the
    // spec diff between staging and generation.
    const allowedScopes = scopesForServices(args.services);
    const allFacts = [...specFacts, ...manifestFacts, ...compatFacts];
    const scopedFacts = allowedScopes ? allFacts.filter((fact) => allowedScopes.has(fact.scope)) : allFacts;
    const entries = entriesFromGroups(groupFacts(scopedFacts), changedFiles, indexes);
    reportScopeValidation(entries, args);

    const output =
      args.format === 'changelog' || args.format === 'markdown'
        ? renderChangelogMarkdown(entries, args)
        : `${JSON.stringify(entries, null, 2)}\n`;
    if (args.output) {
      writeFileSync(args.output, output);
    } else {
      process.stdout.write(output);
    }
  } finally {
    if (args._tmpdir) rmSync(args._tmpdir, { recursive: true, force: true });
    if (args._compatTmpdir) rmSync(args._compatTmpdir, { recursive: true, force: true });
  }
}
