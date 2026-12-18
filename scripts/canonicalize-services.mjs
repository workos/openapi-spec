#!/usr/bin/env node
/**
 * Canonicalize a `--services` list to the post-mount service names that
 * `oagen generate` accepts.
 *
 * Callers (dashboards, manual dispatches) sometimes pass a raw *pre-mount* spec
 * tag — e.g. `UserManagementRedirectUris`, whose operations mount onto
 * `UserManagement`. `oagen generate --services` only accepts post-mount names
 * and hard-fails on anything else ("Unknown --services: …"), so a single stale
 * tag fails the whole generation job.
 *
 * The raw→post-mount mapping is read from `oagen resolve` (same `oagen.config.ts`
 * — mountRules, hints — that `oagen generate` applies), so this producer can
 * never disagree with the validator. A name that is already post-mount, or that
 * oagen has never heard of (a genuine typo), passes through unchanged — so real
 * unknown-service typos still fail loudly at generation.
 *
 * `oagen resolve` reports only the tags of the current spec. A caller can still
 * send a tag that a spec update removed (`PipesProvider`, after its operations
 * moved to the `pipes` tag). The mount rule for that tag stays in
 * `src/policy/mount-rules.ts`, and that rule gives the post-mount service.
 *
 * A selection that names EVERY post-mount service prints an empty list, so the
 * caller falls through to full (unscoped) generation. `oagen generate --services`
 * deliberately disables pruning so unselected services' files survive — but when
 * everything is selected there is nothing to protect, and pruning is what
 * deletes the orphaned resource + test files a mount rule leaves behind (e.g.
 * `OrganizationsDataProviders` folding onto `Pipes`: the client drops the old
 * accessor, and a scoped run would leave its test on disk calling it).
 *
 * `oagen generate --public-client` narrows the spec to the public-client
 * surface before it validates `--services`. That surface holds fewer services
 * than the full spec (`SSO` and `UserManagement` for the mobile SDKs). A batch
 * selects services from the full roster, thus a partial selection can name a
 * service that the surface does not hold, and oagen rejects the run. With
 * `--public-client`, this script removes each such name from the selection
 * (`narrowToSurface`). The cover-all check then uses the roster of the surface.
 * When no selected service is on the surface, the script prints nothing and
 * exits with `EXIT_NO_SURFACE_SERVICE`: the SDK has nothing to generate.
 *
 * CLI:  node scripts/canonicalize-services.mjs --spec <path> --services <csv> [--public-client]
 *       → prints the canonical, de-duplicated CSV to stdout.
 * On any resolve failure it warns on stderr and echoes the input unchanged, so
 * the guardrail can only help, never introduce a new failure mode.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolveMountTarget } from "@workos/oagen";

/**
 * Exit status for a selection that holds no service of the public-client
 * surface. The caller must not run `oagen generate`: an empty list means full
 * generation, and that writes services that the batch did not select.
 */
export const EXIT_NO_SURFACE_SERVICE = 3;

/**
 * Index `oagen resolve` output into the two facts canonicalization needs.
 * `mountOn` is *per operation*, so a raw tag can have some operations remounted
 * away while others stay — which means a name can be BOTH a valid post-mount
 * service in its own right AND the source tag of some remounted operations
 * (e.g. `Organizations`: most ops stay, an org-scoped audit-logs endpoint
 * remounts onto `AuditLogs`). So we track:
 *   - postMount:    every valid post-mount service name (`op.mountOn || op.service`)
 *   - targetsByTag: raw service tag → the sorted set of post-mount services its
 *                   operations land on
 * @param {Array<{ service?: string; mountOn?: string | null }>} operations
 * @returns {{ postMount: Set<string>, targetsByTag: Map<string, string[]> }}
 */
export function buildServiceIndex(operations) {
  const postMount = new Set();
  const targetSets = new Map();
  for (const op of operations) {
    if (!op || !op.service) continue;
    const target = op.mountOn || op.service;
    postMount.add(target);
    if (!targetSets.has(op.service)) targetSets.set(op.service, new Set());
    targetSets.get(op.service).add(target);
  }
  const targetsByTag = new Map();
  for (const [tag, set] of targetSets) {
    targetsByTag.set(tag, [...set].sort((a, b) => a.localeCompare(b)));
  }
  return { postMount, targetsByTag };
}

/**
 * Canonicalize each input service to the post-mount name(s) oagen accepts,
 * de-duplicating while preserving first-seen order.
 *   - already a valid post-mount service → kept as-is
 *   - a pure pre-mount tag (never itself a post-mount target) → replaced by the
 *     post-mount service(s) its operations land on
 *   - a tag that the spec no longer has, with a mount rule that gives a
 *     post-mount service → replaced by that service (see `retiredTarget`)
 *   - anything oagen has never seen → passed through unchanged, so genuine
 *     typos still fail loudly at `oagen generate`
 * @param {string[]} services
 * @param {{ postMount: Set<string>, targetsByTag: Map<string, string[]> }} index
 * @param {Record<string, string>} [mountRules]
 * @returns {string[]}
 */
export function canonicalizeServices(services, index, mountRules = {}) {
  const seen = new Set();
  const out = [];
  const add = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  for (const raw of services) {
    const name = raw.trim();
    if (!name) continue;
    if (index.postMount.has(name)) {
      add(name);
    } else if (index.targetsByTag.has(name)) {
      for (const target of index.targetsByTag.get(name)) add(target);
    } else {
      add(retiredTarget(name, index, mountRules) ?? name);
    }
  }
  return out;
}

/**
 * The post-mount service for a tag that the spec no longer has.
 *
 * The index holds only the tags of the current spec. Stored data (the rows of
 * a dashboard, an old dispatch) can still carry a tag that a spec update
 * removed. The mount rule for that tag stays in `mountRules`. The lookup is
 * `resolveMountTarget` from oagen, thus an exact key and a wildcard key have
 * the same precedence as in `oagen generate`.
 *
 * Returns null when no rule matches the name, or when the rule target is not a
 * post-mount service. The caller then keeps the name, and `oagen generate`
 * rejects it.
 * @param {string} name
 * @param {{ postMount: Set<string> }} index
 * @param {Record<string, string>} mountRules
 * @returns {string | null}
 */
function retiredTarget(name, index, mountRules) {
  const target = resolveMountTarget(name, mountRules);
  return target !== name && index.postMount.has(target) ? target : null;
}

/**
 * Limit a canonical selection to the services of a narrowed surface.
 *
 * `index` is the roster of the full spec. `surface` is the roster that
 * `oagen generate` validates against (the public-client surface). A name that
 * the full spec has and the surface does not have is a valid selection for
 * other SDKs, thus it goes to `dropped`. A name that no roster has stays in
 * `services`, and `oagen generate` rejects it (a typo still fails).
 * @param {string[]} canonical
 * @param {{ postMount: Set<string> }} index
 * @param {{ postMount: Set<string> }} surface
 * @returns {{ services: string[], dropped: string[] }}
 */
export function narrowToSurface(canonical, index, surface) {
  const services = [];
  const dropped = [];
  for (const name of canonical) {
    if (index.postMount.has(name) && !surface.postMount.has(name)) dropped.push(name);
    else services.push(name);
  }
  return { services, dropped };
}

/**
 * Aliases for the tags that the spec no longer has: tag → post-mount service.
 *
 * `serviceAliases` in `@workos/openapi-spec/services` comes from the tags of
 * the current spec. A consumer that keeps old service names also needs an
 * alias for a removed tag. Each exact `mountRules` key that has no operation
 * in the spec gives one alias, when its target is a post-mount service.
 *
 * A wildcard key (`Agents*`) gives no alias, because a map cannot hold a
 * pattern.
 * @param {{ postMount: Set<string>, targetsByTag: Map<string, string[]> }} index
 * @param {Record<string, string>} [mountRules]
 * @returns {Record<string, string>}
 */
export function retiredServiceAliases(index, mountRules = {}) {
  const aliases = {};
  for (const key of Object.keys(mountRules).sort((a, b) => a.localeCompare(b))) {
    if (key.endsWith("*")) continue;
    if (index.postMount.has(key) || index.targetsByTag.has(key)) continue;
    const target = retiredTarget(key, index, mountRules);
    if (target) aliases[key] = target;
  }
  return aliases;
}

/**
 * Load `mountRules` from the policy source. Node.js 24 reads the TypeScript
 * file directly, thus the caller does not need `npm run build:policy`.
 * @returns {Promise<Record<string, string>>}
 */
export async function loadMountRules() {
  const mod = await import(new URL("../src/policy/mount-rules.ts", import.meta.url));
  return mod.mountRules ?? {};
}

/**
 * True when `canonical` is exactly the full set of post-mount services — the
 * caller selected everything. Set equality, not superset: an unknown name
 * riding along keeps the run scoped so `oagen generate` still rejects the typo.
 * @param {string[]} canonical
 * @param {{ postMount: Set<string> }} index
 * @returns {boolean}
 */
export function coversAllServices(canonical, index) {
  if (index.postMount.size === 0) return false;
  const selected = new Set(canonical);
  if (selected.size !== index.postMount.size) return false;
  for (const name of index.postMount) if (!selected.has(name)) return false;
  return true;
}

/** Parse a comma-separated services string into trimmed, non-empty names. */
export function parseCsv(csv) {
  return (csv ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveOperations(spec, { publicClient = false } = {}) {
  const args = ["oagen", "resolve", "--spec", spec, "--format", "json"];
  if (publicClient) args.push("--public-client");
  const raw = execFileSync("npx", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ops = JSON.parse(raw);
  if (!Array.isArray(ops)) throw new Error("oagen resolve did not return an array");
  return ops;
}

async function main(argv) {
  let spec = "spec/open-api-spec.yaml";
  let servicesCsv = "";
  let publicClient = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--spec") spec = argv[++i];
    else if (argv[i] === "--services") servicesCsv = argv[++i];
    else if (argv[i] === "--public-client") publicClient = true;
  }

  const input = parseCsv(servicesCsv);
  if (input.length === 0) {
    process.stdout.write("");
    return;
  }

  // Without the mount rules, a removed tag stays in the list as before and
  // `oagen generate` rejects it. Each tag of the current spec still resolves.
  let mountRules = {};
  try {
    mountRules = await loadMountRules();
  } catch (err) {
    process.stderr.write(
      `canonicalize-services: could not load the mount rules (${err.message}); ` +
        "a tag that the spec no longer has stays in the list\n",
    );
  }

  try {
    const index = buildServiceIndex(resolveOperations(spec));
    let canonical = canonicalizeServices(input, index, mountRules);
    // The roster that `oagen generate` validates the selection against.
    let roster = index;
    if (publicClient) {
      roster = buildServiceIndex(resolveOperations(spec, { publicClient: true }));
      // An empty surface is a defect of the spec or the config. Keep the list
      // as it is, and let `oagen generate` report the defect.
      if (roster.postMount.size === 0) throw new Error("the public-client surface has no service");
      const narrowed = narrowToSurface(canonical, index, roster);
      if (narrowed.dropped.length > 0) {
        process.stderr.write(
          `canonicalize-services: the public-client surface does not hold ${narrowed.dropped.join(", ")}; ` +
            "removed from the selection\n",
        );
      }
      canonical = narrowed.services;
      if (canonical.length === 0) {
        process.stderr.write(
          "canonicalize-services: no selected service is on the public-client surface\n",
        );
        process.exitCode = EXIT_NO_SURFACE_SERVICE;
        return;
      }
    }
    if (coversAllServices(canonical, roster)) {
      process.stderr.write(
        `canonicalize-services: selection covers all ${roster.postMount.size} services; ` +
          "running unscoped so oagen prunes orphaned files\n",
      );
      process.stdout.write("");
      return;
    }
    process.stdout.write(canonical.join(","));
  } catch (err) {
    // Degrade to today's behavior: pass the list through untouched so
    // `oagen generate` still runs (and still validates the names itself).
    process.stderr.write(
      `canonicalize-services: could not resolve post-mount names (${err.message}); ` +
        "passing --services through unchanged\n",
    );
    process.stdout.write(input.join(","));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv);
}
