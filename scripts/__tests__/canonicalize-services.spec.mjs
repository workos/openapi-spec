import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildServiceIndex,
  canonicalizeServices,
  coversAllServices,
  EXIT_NO_SURFACE_SERVICE,
  loadMountRules,
  narrowToSurface,
  parseCsv,
  retiredServiceAliases,
} from "../canonicalize-services.mjs";

// Mirror of a slice of `oagen resolve --format json` output. Note `Organizations`:
// most of its ops stay, but one remounts onto `AuditLogs` — so `Organizations`
// is simultaneously a valid post-mount service AND a source tag with a remounted
// op. This split-mount case is the one that must NOT collapse `Organizations`.
const OPERATIONS = [
  { service: "UserManagement", mountOn: null, path: "/user_management/users" },
  { service: "UserManagementRedirectUris", mountOn: "UserManagement", path: "/user_management/redirect_uris" },
  { service: "Connections", mountOn: "SSO", path: "/connections" },
  { service: "SSO", mountOn: null, path: "/sso/authorize" },
  { service: "Organizations", mountOn: null, path: "/organizations" },
  { service: "Organizations", mountOn: "AuditLogs", path: "/organizations/{id}/audit_logs" },
  { service: "Vault", path: "/vault/objects" },
];

test("buildServiceIndex records every valid post-mount service", () => {
  const { postMount } = buildServiceIndex(OPERATIONS);
  for (const s of ["UserManagement", "SSO", "Organizations", "AuditLogs", "Vault"]) {
    assert.ok(postMount.has(s), `expected ${s} in post-mount set`);
  }
  // A pure pre-mount tag is never itself a post-mount target.
  assert.equal(postMount.has("UserManagementRedirectUris"), false);
  assert.equal(postMount.has("Connections"), false);
});

test("buildServiceIndex maps a tag to the sorted set of its operations' targets", () => {
  const { targetsByTag } = buildServiceIndex(OPERATIONS);
  assert.deepEqual(targetsByTag.get("UserManagementRedirectUris"), ["UserManagement"]);
  assert.deepEqual(targetsByTag.get("Connections"), ["SSO"]);
  // Split mount: both the stay-put and remounted targets, sorted.
  assert.deepEqual(targetsByTag.get("Organizations"), ["AuditLogs", "Organizations"]);
});

test("canonicalizeServices folds a pure pre-mount tag onto its post-mount service", () => {
  const index = buildServiceIndex(OPERATIONS);
  assert.deepEqual(
    canonicalizeServices(["UserManagementRedirectUris"], index),
    ["UserManagement"],
  );
});

test("canonicalizeServices keeps a valid post-mount service even when some ops remount away", () => {
  const index = buildServiceIndex(OPERATIONS);
  // The regression that the naive alias map got wrong: Organizations must NOT
  // collapse to AuditLogs just because one op remounts there.
  assert.deepEqual(canonicalizeServices(["Organizations"], index), ["Organizations"]);
});

test("canonicalizeServices de-duplicates when a tag collapses onto a listed service", () => {
  const index = buildServiceIndex(OPERATIONS);
  // The real regression: the full roster carried both the service and its
  // pre-mount tag. After collapse they must not both appear.
  assert.deepEqual(
    canonicalizeServices(
      ["UserManagement", "UserManagementRedirectUris", "Organizations", "Vault"],
      index,
    ),
    ["UserManagement", "Organizations", "Vault"],
  );
});

test("canonicalizeServices preserves first-seen order", () => {
  const index = buildServiceIndex(OPERATIONS);
  assert.deepEqual(
    canonicalizeServices(["Vault", "Connections", "SSO"], index),
    ["Vault", "SSO"],
  );
});

test("canonicalizeServices passes unknown names through unchanged (typos still fail loudly)", () => {
  const index = buildServiceIndex(OPERATIONS);
  assert.deepEqual(
    canonicalizeServices(["UserManagment", "Vault"], index),
    ["UserManagment", "Vault"],
  );
});

test("parseCsv trims whitespace and drops empties", () => {
  assert.deepEqual(parseCsv("Vault, SSO ,,UserManagement"), [
    "Vault",
    "SSO",
    "UserManagement",
  ]);
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv(undefined), []);
});

// postMount for OPERATIONS is exactly these five.
const ALL_POST_MOUNT = ["UserManagement", "SSO", "Organizations", "AuditLogs", "Vault"];

test("coversAllServices is true when the selection equals the full post-mount set", () => {
  const index = buildServiceIndex(OPERATIONS);
  assert.equal(coversAllServices(ALL_POST_MOUNT, index), true);
  assert.equal(coversAllServices([...ALL_POST_MOUNT].reverse(), index), true);
});

test("coversAllServices is false when any service is missing", () => {
  const index = buildServiceIndex(OPERATIONS);
  assert.equal(coversAllServices(ALL_POST_MOUNT.slice(0, -1), index), false);
  assert.equal(coversAllServices([], index), false);
});

test("coversAllServices stays false when an unknown name rides along (typos still fail loudly)", () => {
  const index = buildServiceIndex(OPERATIONS);
  assert.equal(coversAllServices([...ALL_POST_MOUNT, "Vualt"], index), false);
});

test("coversAllServices is false against an empty index", () => {
  assert.equal(coversAllServices(["SSO"], buildServiceIndex([])), false);
});

test("a pre-mount tag folded onto a listed service still yields full coverage after canonicalization", () => {
  const index = buildServiceIndex(OPERATIONS);
  const canonical = canonicalizeServices(
    ["UserManagementRedirectUris", "Connections", ...ALL_POST_MOUNT],
    index,
  );
  assert.equal(coversAllServices(canonical, index), true);
});

// A spec update moved the `pipes.provider` operations to the `pipes` tag and
// removed the tag. No operation resolves to `PipesProvider` now, but the mount
// rule stays. A dashboard that stored the name before the update still sends it.
const RETIRED_TAG_OPERATIONS = [
  { service: "DataIntegrations", mountOn: "Pipes", path: "/data-integrations" },
  { service: "UserManagement", mountOn: null, path: "/user_management/users" },
  { service: "Vault", path: "/vault/objects" },
];
const MOUNT_RULES = {
  DataIntegrations: "Pipes",
  PipesProvider: "Pipes",
  "UserManagement*": "UserManagement",
  // The target of this rule is not a post-mount service of the spec above.
  FeatureFlagsTargetTypes: "FlagTargetTypes",
};

test("canonicalizeServices folds a tag that the spec no longer has onto its mount rule target", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  assert.equal(index.targetsByTag.has("PipesProvider"), false);
  assert.deepEqual(canonicalizeServices(["PipesProvider"], index, MOUNT_RULES), ["Pipes"]);
});

test("canonicalizeServices folds a removed tag that only a wildcard mount rule matches", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  assert.deepEqual(
    canonicalizeServices(["UserManagementInvitations"], index, MOUNT_RULES),
    ["UserManagement"],
  );
});

test("a selection of every service plus a removed tag still gives full coverage", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  // The dispatch that failed: each post-mount service and `PipesProvider`.
  const canonical = canonicalizeServices(
    ["Pipes", "PipesProvider", "UserManagement", "Vault"],
    index,
    MOUNT_RULES,
  );
  assert.deepEqual(canonical, ["Pipes", "UserManagement", "Vault"]);
  assert.equal(coversAllServices(canonical, index), true);
});

test("canonicalizeServices keeps a removed tag when its rule target is not a post-mount service", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  assert.deepEqual(
    canonicalizeServices(["FeatureFlagsTargetTypes"], index, MOUNT_RULES),
    ["FeatureFlagsTargetTypes"],
  );
});

test("canonicalizeServices keeps a name that no mount rule matches (typos still fail loudly)", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  assert.deepEqual(
    canonicalizeServices(["Pipse", "UserManagment", "Vault"], index, MOUNT_RULES),
    ["Pipse", "UserManagment", "Vault"],
  );
});

test("canonicalizeServices keeps a removed tag when the caller gives no mount rules", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  assert.deepEqual(canonicalizeServices(["PipesProvider"], index), ["PipesProvider"]);
});

test("retiredServiceAliases gives an alias for each exact rule key that the spec no longer has", () => {
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  // `DataIntegrations` is a tag of the spec, thus the spec gives its alias.
  // A wildcard key and a rule with an unknown target give no alias.
  assert.deepEqual(retiredServiceAliases(index, MOUNT_RULES), { PipesProvider: "Pipes" });
  assert.deepEqual(retiredServiceAliases(index), {});
});

test("the policy mount rules fold PipesProvider onto Pipes", async () => {
  const mountRules = await loadMountRules();
  const index = buildServiceIndex(RETIRED_TAG_OPERATIONS);
  assert.deepEqual(canonicalizeServices(["PipesProvider"], index, mountRules), ["Pipes"]);
  assert.equal(retiredServiceAliases(index, mountRules).PipesProvider, "Pipes");
});

// A public-client run (`oagen generate --public-client`) validates the
// selection against the public-client surface. The surface holds some of the
// operations of the full spec, thus it has fewer post-mount services.
const SURFACE_OPERATIONS = [
  { service: "UserManagement", mountOn: null, path: "/user_management/authorize" },
  { service: "SSO", mountOn: null, path: "/sso/authorize" },
];

test("narrowToSurface removes a service that the surface does not hold", () => {
  const index = buildServiceIndex(OPERATIONS);
  const surface = buildServiceIndex(SURFACE_OPERATIONS);
  assert.deepEqual(narrowToSurface(["Vault", "SSO", "Organizations"], index, surface), {
    services: ["SSO"],
    dropped: ["Vault", "Organizations"],
  });
});

test("a partial selection that holds each surface service covers the surface", () => {
  const index = buildServiceIndex(OPERATIONS);
  const surface = buildServiceIndex(SURFACE_OPERATIONS);
  // The dispatch that failed: some services of the full spec, with each
  // service of the surface among them. It does not cover the full spec.
  const canonical = canonicalizeServices(
    ["Organizations", "Connections", "UserManagementRedirectUris", "Vault"],
    index,
  );
  assert.equal(coversAllServices(canonical, index), false);
  const { services } = narrowToSurface(canonical, index, surface);
  assert.deepEqual(services, ["SSO", "UserManagement"]);
  assert.equal(coversAllServices(services, surface), true);
});

test("narrowToSurface keeps one surface service as a scoped selection", () => {
  const index = buildServiceIndex(OPERATIONS);
  const surface = buildServiceIndex(SURFACE_OPERATIONS);
  const { services } = narrowToSurface(["Vault", "SSO"], index, surface);
  assert.deepEqual(services, ["SSO"]);
  assert.equal(coversAllServices(services, surface), false);
});

test("narrowToSurface gives an empty selection when no selected service is on the surface", () => {
  const index = buildServiceIndex(OPERATIONS);
  const surface = buildServiceIndex(SURFACE_OPERATIONS);
  assert.deepEqual(narrowToSurface(["Vault", "AuditLogs"], index, surface), {
    services: [],
    dropped: ["Vault", "AuditLogs"],
  });
});

test("narrowToSurface keeps a name that no roster has (typos still fail loudly)", () => {
  const index = buildServiceIndex(OPERATIONS);
  const surface = buildServiceIndex(SURFACE_OPERATIONS);
  const { services, dropped } = narrowToSurface(["Vualt", "Vault", "SSO"], index, surface);
  assert.deepEqual(services, ["Vualt", "SSO"]);
  assert.deepEqual(dropped, ["Vault"]);
  // The typo keeps the run scoped, thus `oagen generate` rejects it.
  assert.equal(coversAllServices(services, surface), false);
});

test("sdk-generate.sh reads the same exit status for an empty surface selection", async () => {
  const { readFile } = await import("node:fs/promises");
  const script = await readFile(new URL("../sdk-generate.sh", import.meta.url), "utf8");
  assert.match(script, new RegExp(`"\\$CANONICALIZE_STATUS" -eq ${EXIT_NO_SURFACE_SERVICE} \\]\\]`));
});
