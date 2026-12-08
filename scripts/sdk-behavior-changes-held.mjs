#!/usr/bin/env node
/**
 * Limit `oagen diff` behavior changes to the surface a public-client SDK holds.
 *
 * generate-prs.yml renders the server-default flips (`param-default-changed`)
 * of the spec diff into forced major-bump lines on its own, outside
 * sdk-release-metadata.mjs. A public-client SDK (the mobile SDKs) holds a
 * slice of the spec, so a flip on an operation it never generated must not
 * reach its changelog or decide its version. This is the same limit
 * `factsHeldBySdk` applies to the entries: an operation is held when one of
 * the SDK's manifests records its route.
 *
 * Reads the JSON array on stdin and prints the kept entries. A full-surface
 * SDK's array passes through unchanged. On any failure it warns on stderr and
 * echoes the input unchanged, so the guardrail can only help, never introduce
 * a new failure mode.
 *
 * CLI:  node scripts/sdk-behavior-changes-held.mjs \
 *         --sdk-manifest-before <file> --sdk-manifest-after <file> \
 *         --old-ir <file> --new-ir <file>
 */
import { readFileSync } from 'node:fs';

import { behaviorChangesHeldBySdk, buildIndexes } from './sdk-release-metadata.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    args[arg.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return args;
}

function readJson(path, fallback) {
  if (!path) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

const input = readFileSync(0, 'utf8');
try {
  const args = parseArgs(process.argv.slice(2));
  const behaviorChanges = JSON.parse(input);
  if (!Array.isArray(behaviorChanges)) throw new Error('stdin is not a JSON array');
  const indexes = buildIndexes([readJson(args['old-ir'], null), readJson(args['new-ir'], null)]);
  const kept = behaviorChangesHeldBySdk(
    behaviorChanges,
    readJson(args['sdk-manifest-before'], null),
    readJson(args['sdk-manifest-after'], null),
    indexes,
  );
  process.stdout.write(`${JSON.stringify(kept)}\n`);
} catch (error) {
  process.stderr.write(`sdk-behavior-changes-held: ${error?.message ?? error}; passing the input through\n`);
  process.stdout.write(input);
}
