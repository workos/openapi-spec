# WorkOS OpenAPI Specification

This repository contains the [OpenAPI specification](https://github.com/OAI/OpenAPI-Specification) for the [WorkOS API](https://workos.com/docs/reference).

## Overview

The WorkOS API provides a comprehensive platform for enterprise-ready features including:

- **User Management** - Authentication, identity, and user lifecycle management
- **Organization Management** - Multi-tenancy and organization-level configurations
- **Directory Sync** - Automated user provisioning with SCIM and directory providers
- **Single Sign-On (SSO)** - SAML and OIDC identity provider integrations
- **Audit Logs** - Comprehensive event logging and exports
- **API Keys** - Programmatic access management
- **Authorization** - Role-based access control (RBAC) and permissions

## Specification

- **OpenAPI Version:** 3.1.1
- **Format:** YAML
- **File:** [`spec/open-api-spec.yaml`](spec/open-api-spec.yaml)

## SDK Generation

This repository is the canonical source for SDK generation. The consumer policy lives under [`src/policy/`](src/policy/) — split into focused modules ([`operation-hints.ts`](src/policy/operation-hints.ts), [`mount-rules.ts`](src/policy/mount-rules.ts), [`mount-docs.ts`](src/policy/mount-docs.ts) for the heading of each SDK class that the mount rules make from two or more tags, [`model-hints.ts`](src/policy/model-hints.ts), [`transforms.ts`](src/policy/transforms.ts) for the NestJS `operationId` transform / schema-name transform / pre-IR spec overlay, and [`types.ts`](src/policy/types.ts) for vendored type definitions). The barrel [`src/policy/index.ts`](src/policy/index.ts) re-exports the whole thing and is published as `@workos/openapi-spec/policy` so downstream consumers (the WorkOS docs build's snippet generators, partner tooling) can apply the exact same naming conventions the SDKs use.

`oagen.config.ts` at the repo root is a thin shim that combines that policy with the `workosEmittersPlugin` bundle from `@workos/oagen-emitters` and feeds the whole thing to `npx oagen generate`.

### Generating the Node SDK locally

Node generation is manual. Leave Node out of `.github/sdk-matrix.json` so the spec workflows do not generate or publish changes to `workos-node`.

Use the matching `feat/node-sdk-generation` branches of this repository, `oagen` and `oagen-emitters`. Install dependencies in each checkout and in the target SDK. Build `oagen` first, then build the emitters against it. While testing local branches, point the installed `@workos/oagen` and `@workos/oagen-emitters` packages here at those builds.

Run from this directory with a clean checkout of the corresponding Node migration branch. Each branch supplies the SDK-specific helpers and protected methods for its service. For example, regenerate API Keys with

```bash
npm run sdk:generate -- --lang node --services ApiKeys --output /absolute/path/to/workos-node
```

The script selects `oagen.node.config.ts` and extracts the SDK surface from the target checkout's HEAD. Separate multiple names with commas. Select services whose migration branches are present in the checkout.

The Node configuration covers 24 services after mounting related operations together. The service names are `AdminPortal`, `Agents`, `ApiKeys`, `AuditLogs`, `Authorization`, `ClientApi`, `Connect`, `DirectorySync`, `Events`, `FeatureFlags`, `Groups`, `MultiFactorAuth`, `OrganizationDomains`, `Organizations`, `OrganizationsIssuerTrusts`, `Pipes`, `PlatformTeams`, `ProtectedResources`, `Radar`, `SSO`, `UserManagement`, `Vault`, `Webhooks` and `Widgets`.

For a full build, first combine the migration branches in a local SDK checkout and commit the combined state. The SDK maintains its own public entry points, including the four new clients, plus methods such as agent credential validation. Omit `--services` to generate all services, then check the SDK.

```bash
npm run sdk:generate -- --lang node --output /absolute/path/to/workos-node
cd /absolute/path/to/workos-node
npm run typecheck
npm run build
npm test -- --ci --runInBand
```

Review the diff in the SDK. The full run also refreshes shared files and previously generated services such as Connect, Pipes and Widgets.

### Orchestration scripts

All SDK orchestration runs from this project.

```bash
# Resolve operation names and review the naming table
npm run sdk:resolve

# Generate SDK code. A live checkout as --output doubles as the baseline: its
# public API surface is extracted and handed to the emitter so names and
# positions callers depend on survive; --baseline-ref picks an older tag when
# HEAD is not the surface to preserve (a repair release after a broken one),
# and --baseline-mode restore lets that tag win every method it has when the
# broken release also reordered parameters.
npm run sdk:generate -- --lang python --output ~/workos/sdks/backend/python
npm run sdk:generate -- --lang php --output ~/workos/sdks/backend/workos-php --baseline-ref v9.4.0
npm run sdk:generate -- --lang kotlin --output ~/workos/workos-kotlin --baseline-ref v7.4.0 --baseline-mode restore

# The mobile SDKs hold only the operations the spec marks x-public-client,
# without client_secret (publicClientOmitFields in oagen.config.ts). Their
# manifests record the mode, so every run against them needs --public-client;
# .github/sdk-matrix.json sets public_client: true for them and the workflows
# forward it. A language without an oagen extractor sets skip_compat: true there.
npm run sdk:generate -- --lang android --output ~/workos/sdks/backend/workos-android --public-client
npm run sdk:generate -- --lang ios --output ~/workos/sdks/backend/workos-ios --public-client

# Diff the current spec against the last-generated snapshot
npm run sdk:diff -- --lang python

# Run smoke tests and compat checks against generated output
npm run sdk:verify -- --lang python

# Extract a live SDK's public API surface for compat overlay
npm run sdk:extract -- --lang python
```

### Compat workflow

Check for breaking changes between a live SDK and freshly generated output.

```bash
# 1. Extract baseline snapshot from the live SDK
npm run sdk:compat-extract -- --lang python --sdk-root ~/workos/sdks/backend/python

# 2. Generate new SDK code
npm run sdk:generate -- --lang python --output .oagen/python/sdk

# 3. Extract candidate snapshot from the generated output
npm run sdk:compat-extract -- --lang python --sdk-root .oagen/python/sdk --output .oagen/python/sdk

# 4. Diff baseline vs candidate (exits non-zero on breaking changes)
npm run sdk:compat-diff -- --lang python

# 5. Generate a markdown summary from the diff report
npm run sdk:compat-summary -- --report .oagen/python/compat-report.json

# Cross-language rollup
npm run sdk:compat-summary -- --report .oagen/python/compat-report.json --report .oagen/go/compat-report.json

# Write summary to a file instead of stdout
npm run sdk:compat-summary -- --report .oagen/python/compat-report.json --output summary.md
```

### SDK changelog metadata

The SDK PR workflow writes `.changelog-pending/*.md` fragments from deterministic release entries generated by [`scripts/sdk-release-metadata.mjs`](scripts/sdk-release-metadata.mjs). Entries answer three questions: where the change occurred (`scope`), how severe it is (`feat!`, `feat`, or `fix`), and what changed. Known scopes also include `docs_url`, which the changelog renderer uses to link scope names to WorkOS API reference pages.

Each entry includes `scope_sources` and `scope_candidates` so the chosen scope can be audited. Model and enum scope resolution uses parsed IR references when no explicit symbol taxonomy matches; if the symbol taxonomy and IR references disagree, the script emits a warning with both values. SDK-surface param types that the emitters name from policy-resolved operations (`ListEventsParams` from `Events.list_events`, not the raw `list` the parsed IR carries) resolve through `--resolved-ops`, the JSON output of `oagen resolve --format json`. Automated runs pass `--strict-scopes`, which fails the workflow if a user-facing entry resolves to the fallback `sdk` scope or lacks `docs_url` metadata.

In automation, `.github/workflows/generate-prs.yml` provides the structured `oagen diff`, parsed old/new IR, policy-resolved operations, compat report, and changed SDK files. The script outputs JSON entries; the workflow creates the PR and adds the PR link/number when writing the changelog fragment.

The spec diff starts from the spec each SDK was last generated from, not from the latest spec commit. A batch regenerates everything an SDK is behind on, so [`scripts/resolve-spec-baseline.mjs`](scripts/resolve-spec-baseline.mjs) reads the SDK's committed `.last-synced-sha` (copied in by every batch PR) and maps it to the `openapi-spec` commit that introduced that marker. The window is per SDK: languages whose SDKs were last generated from the same spec describe the same changes, and an SDK that is further behind lists more. Within one window, scopes still differ between languages where one SDK's surface breaks and another's does not. If the SDK has no marker, the workflow warns and falls back to the previous spec-changing commit.

The marker is SDK-wide, and a scoped batch advances it without generating every service. So the workflow also passes the SDK's `.oagen-manifest.json` as committed and as regenerated (`--sdk-manifest-before`, `--sdk-manifest-after`). An operation only the regenerated manifest records is new to that SDK and gets a feature entry even when it reached the spec before the window opened, which covers a service staged for the first time. Other non-breaking changes to a service that an earlier scoped batch left out still fall before the marker and go unreported.

For manual repair of existing fragments, pass the `openapi-spec` workflow commit that triggered the SDK PR. The script uses the spec state at that commit and diffs it against the previous spec-changing commit; add `--spec-base-commit <sha>` to diff from the spec the SDK was generated from instead, as the workflow does.

```bash
# JSON entries, useful for inspection
node scripts/sdk-release-metadata.mjs \
  --spec-commit dee95fc \
  --sdk-repo ../backend/workos-dotnet

# Full markdown fragment for replacing an existing .changelog-pending file
node scripts/sdk-release-metadata.mjs \
  --spec-commit dee95fc \
  --sdk-repo ../backend/workos-dotnet \
  --format changelog \
  --pr-number 263 \
  --pr-url https://github.com/workos/workos-dotnet/pull/263
```

`--pr-number` and `--pr-url` only affect manual `--format changelog` output: they render the first fragment line with a PR link. Automated runs do not pass them because the workflow already gets the PR URL from `gh pr create`.

Run `node scripts/sdk-release-metadata.mjs --help` for all options.

### Local development

Install dependencies:

```bash
npm ci
```

Sanity check the config and spec wiring:

```bash
npm run sdk:check
```

Common local loop:

```bash
# Review resolved operation names and mounts
npm run sdk:resolve

# Generate one SDK locally
npm run sdk:generate -- --lang python --output .oagen/python/sdk

# Verify generated output
npm run sdk:verify -- --lang python --output .oagen/python/sdk
```

If you are developing `@workos/oagen` or `@workos/oagen-emitters` locally, link them into this repo:

```bash
npm run dev:link
```

Restore published package resolution:

```bash
npm run dev:unlink
```

To preview the SDK validation PR comment locally, generate compat artifacts and then render the markdown comment from the downloaded or local artifact layout:

```bash
node scripts/sdk-compat-pr-comment.mjs \
  --artifacts-root sdk-diagnostics \
  --output sample.md
```

### Typical workflow

1. Edit `spec/open-api-spec.yaml`
2. Update the relevant file under [`src/policy/`](src/policy/) if the change needs new operation hints, mount rules, model hints, schema renames, or pre-IR transforms (only touch `oagen.config.ts` for changes that affect emitter wiring, e.g. `emitterOptions`)
3. `npm run sdk:resolve` to inspect naming
4. `npm run sdk:generate -- --lang <lang> --output .oagen/<lang>/sdk` to generate
5. `npm run sdk:verify -- --lang <lang> --output .oagen/<lang>/sdk` to verify

Changes to any file under `src/policy/` (or to `operationOverrides.node.json` or `tsdown.config.ts`) trigger a new release of `@workos/openapi-spec` the same way changes to the spec YAML do — see the publish workflow at `.github/workflows/release.yml`.

### Automatic sync conflict resolution

`.github/workflows/resolve-sync-conflicts.yml` keeps autogenerated spec PRs
mergeable when their only conflict is `.last-synced-sha`. It compares the two
source commits in `workos/workos`, keeps the descendant SHA, and merges `main`
into the PR with a GitHub-signed bot commit. Other conflicts and divergent source
history still require manual review; SDK validation and approval requirements
are unchanged.

The workflow runs trusted code from `main`, never PR code. The existing SDK bot
App needs contents write and PR read access to this repository, plus contents
read access to `workos/workos`. Its branch updates trigger SDK validation again.

Preview locally with an authenticated `gh` that can read both repositories:

```bash
node scripts/resolve-sync-conflicts.mjs --pr 184
node --test scripts/__tests__/resolve-sync-conflicts.spec.mjs
```

The script is read-only on GitHub unless `--write` is supplied; writes require a
bot installation token so GitHub can sign the merge commit. Manual workflow runs
also default to dry-run. A new `pull_request_target` workflow must land on `main`
before it can resolve PRs automatically; local previews work before then.

## Grabbing from npm

The spec is published to npm as [`@workos/openapi-spec`](https://www.npmjs.com/package/@workos/openapi-spec).

```bash
npm install @workos/openapi-spec
```

### Usage

The package ships TypeScript types generated from the spec, the raw `open-api-spec.yaml` file, the SDK resolution policy module, and the Node-specific operation overrides.

| Export                                | What it gives you                                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `@workos/openapi-spec`                | Generated TypeScript `paths` / `components` / `operations` types (default), spec YAML as file. |
| `@workos/openapi-spec/spec`           | Path to the bundled `open-api-spec.yaml`.                                                      |
| `@workos/openapi-spec/policy`         | Operation hints, mount rules, model hints, and transform functions used by SDK generation.    |
| `@workos/openapi-spec/operation-overrides/node` | JSON path for the Node-emitter-specific operation overrides.                            |

**TypeScript types:**

```ts
import type { paths, components, operations } from "@workos/openapi-spec";

type User = components["schemas"]["User"];

type CreateUserRequest =
  paths["/user_management/users"]["post"]["requestBody"]["content"]["application/json"];

type CreateUserResponse =
  paths["/user_management/users"]["post"]["responses"]["201"]["content"]["application/json"];

// Annotate HTTP client responses with the generated types:
const res = await fetch("https://api.workos.com/user_management/users/user_123");
const user: components["schemas"]["User"] = await res.json();
```

The types follow the [`openapi-typescript`](https://openapi-ts.dev) layout: top-level `paths`, `components`, and `operations` interfaces.

**Loading the raw spec (Node.js, ESM):**

```ts
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import yaml from "js-yaml";

const require = createRequire(import.meta.url);
const specPath = require.resolve("@workos/openapi-spec/spec");
const spec = yaml.load(readFileSync(specPath, "utf8"));

console.log(spec.info.title, spec.info.version);
```

**Loading the raw spec (Node.js, CommonJS):**

```js
const { readFileSync } = require("node:fs");
const yaml = require("js-yaml");

const specPath = require.resolve("@workos/openapi-spec/spec");
const spec = yaml.load(readFileSync(specPath, "utf8"));
```

**Bundlers (Vite, webpack, etc.) with a YAML loader:**

```ts
import spec from "@workos/openapi-spec/spec";
```

**Applying the SDK resolution policy (e.g. for docs code snippets):**

The `/policy` export exposes the same hints, mount rules, and transforms that drive SDK generation, so downstream tooling can resolve operations against the WorkOS spec with method names, mount targets, and parameter shapes that match the published SDKs.

```ts
import { parseSpec, resolveOperations } from "@workos/oagen";
import {
  operationHints,
  mountRules,
  modelHints,
  nestjsOperationIdTransform,
  schemaNameTransform,
  transformSpec,
} from "@workos/openapi-spec/policy";

const spec = await parseSpec("./open-api-spec.yaml", {
  operationIdTransform: nestjsOperationIdTransform,
  schemaNameTransform,
  transformSpec,
});

const resolved = resolveOperations(spec, operationHints, mountRules);
```

`@workos/oagen` is installed transitively when you install `@workos/openapi-spec` — no separate add needed.

The vendored type aliases (`OperationHint`, `SplitHint`, `OpenApiDocument`) are inlined into the published `policy.d.mts`, so TypeScript users get full autocomplete without having to import types from `@workos/oagen` themselves.

## Generating Postman Collections

This repository includes scripts to generate Postman collections from the OpenAPI specification. See the `scripts/postman` folder for more information.

## Support

- [WorkOS Documentation](https://workos.com/docs)
- [API Reference](https://workos.com/docs/reference)
- [Support](https://workos.com/support)

## License

This OpenAPI specification is available under the [MIT License](LICENSE).
