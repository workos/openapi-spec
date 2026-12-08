import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

// The heading of an SDK class comes from the spec tag that has the name of the
// class. A class that the mount rules make from two or more tags has no such
// tag, so `src/policy/mount-docs.ts` gives it one. These tests keep that table
// in step with the spec and with the mount rules.

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const { addMountDocTags, mountDocs } = await import('../../src/policy/mount-docs.ts');

const oagen = (...args) =>
  execFileSync('npx', ['--no-install', 'oagen', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

const specTags = () => loadYaml(readFileSync(new URL('../../spec/open-api-spec.yaml', import.meta.url), 'utf8')).tags;

/** One spelling for a tag name and a class name: `audit-logs`, `AuditLogs` and `sso`, `SSO`. */
const fold = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const withoutWarnings = (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  return warnings;
};

test('an entry with a tag copies the description and the docs link of that spec tag', (t) => {
  const warnings = withoutWarnings(t);
  const link = { url: 'https://workos.com/docs/reference/workos-connect' };
  const spec = {
    tags: [
      { name: 'applications', description: 'Manage Connect Applications.' },
      { name: 'workos-connect', description: 'A unified interface.', externalDocs: link },
    ],
  };

  addMountDocTags(spec, { Connect: { tag: 'workos-connect' } });

  assert.deepEqual(spec.tags, [
    { name: 'applications', description: 'Manage Connect Applications.' },
    { name: 'workos-connect', description: 'A unified interface.', externalDocs: link },
    { name: 'Connect', description: 'A unified interface.', externalDocs: link },
  ]);
  assert.deepEqual(warnings, []);
});

test('an entry with a description gives the text, also for a spec with no tags', (t) => {
  withoutWarnings(t);
  const spec = {};
  addMountDocTags(spec, { UserManagement: { description: 'Manage users.' } });
  assert.deepEqual(spec.tags, [{ name: 'UserManagement', description: 'Manage users.' }]);
});

test('an entry with a description and a docs link gives the two', (t) => {
  withoutWarnings(t);
  const spec = { tags: [] };
  const docsUrl = 'https://workos.com/docs/reference/authkit';
  addMountDocTags(spec, { UserManagement: { description: 'Manage users.', docsUrl } });
  assert.deepEqual(spec.tags, [
    { name: 'UserManagement', description: 'Manage users.', externalDocs: { url: docsUrl } },
  ]);
});

test('an entry that names a tag the spec does not have is skipped with a warning', (t) => {
  const warnings = withoutWarnings(t);
  const spec = { tags: [{ name: 'applications' }, null, 'not a tag'] };

  addMountDocTags(spec, { Connect: { tag: 'workos-connect' }, Agents: { description: 'Manage agents.' } });

  assert.deepEqual(spec.tags, [{ name: 'applications' }, null, 'not a tag', { name: 'Agents', description: 'Manage agents.' }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no tag "workos-connect" for the SDK class Connect/);
});

test('a class that already has a tag with its name keeps that tag, so a second call adds nothing', (t) => {
  withoutWarnings(t);
  const docs = { Connect: { tag: 'workos-connect' }, UserManagement: { description: 'Manage users.' } };
  const spec = { tags: [{ name: 'workos-connect', description: 'A unified interface.' }] };

  addMountDocTags(spec, docs);
  const afterFirstCall = structuredClone(spec.tags);
  addMountDocTags(spec, docs);

  assert.deepEqual(spec.tags, afterFirstCall);
  assert.equal(spec.tags.length, 3);
});

test('a spec with nothing to add keeps its tags value', (t) => {
  withoutWarnings(t);
  const spec = { paths: {} };
  addMountDocTags(spec, {});
  assert.equal('tags' in spec, false);
});

test('every mountDocs entry names a tag that the spec has', () => {
  const names = new Set(specTags().map((tag) => tag.name));
  for (const [mountTarget, doc] of Object.entries(mountDocs)) {
    if ('tag' in doc) {
      assert.ok(names.has(doc.tag), `mountDocs.${mountTarget} names the tag "${doc.tag}", which the spec does not have`);
    } else {
      assert.ok(doc.description.trim() !== '', `mountDocs.${mountTarget} has no text`);
    }
  }
});

test('every SDK class that holds two or more spec tags has a heading', () => {
  const operations = JSON.parse(oagen('resolve', '--spec', 'spec/open-api-spec.yaml', '--format', 'json'));
  const servicesByClass = new Map();
  for (const { mountOn, service } of operations) {
    if (!servicesByClass.has(mountOn)) servicesByClass.set(mountOn, new Set());
    servicesByClass.get(mountOn).add(service);
  }
  const described = new Set(
    specTags()
      .filter((tag) => typeof tag.description === 'string' && tag.description.trim() !== '')
      .map((tag) => fold(tag.name)),
  );

  // An entry for a class that the mount rules no longer make is dead.
  for (const mountTarget of Object.keys(mountDocs)) {
    assert.ok(servicesByClass.has(mountTarget), `mountDocs.${mountTarget} names an SDK class that does not exist`);
  }

  // A class of one tag uses the description of that tag. A class of two or
  // more tags needs a spec tag with its name, or a mountDocs entry.
  const missing = [...servicesByClass]
    .filter(([, services]) => services.size > 1)
    .map(([mountTarget]) => mountTarget)
    .filter((mountTarget) => !described.has(fold(mountTarget)) && !(mountTarget in mountDocs));
  assert.deepEqual(
    missing,
    [],
    `Add a heading to src/policy/mount-docs.ts for: ${missing.join(', ')}. ` +
      'Without it the SDK class gets a generic heading.',
  );
});

test('the spec that oagen reads has a tag for each mountDocs class', () => {
  // `transformSpec` runs before oagen reads the tags. A service that has the
  // name of a class shows the text of the tag with that name: the IR service
  // `UserManagement` showed the text of the `api_keys` tag before.
  const ir = JSON.parse(oagen('parse', '--spec', 'spec/open-api-spec.yaml'));
  const userManagement = ir.services.find((service) => service.name === 'UserManagement');
  assert.equal(userManagement?.description, mountDocs.UserManagement.description);

  // oagen lists the tags in `ApiSpec.tags` from the release that has it.
  if (ir.tags) {
    const texts = new Map(ir.tags.map((tag) => [tag.serviceName, tag.description]));
    const tags = new Map(specTags().map((tag) => [tag.name, tag.description]));
    for (const [mountTarget, doc] of Object.entries(mountDocs)) {
      assert.equal(texts.get(mountTarget), 'tag' in doc ? tags.get(doc.tag) : doc.description, mountTarget);
    }
  }
});
