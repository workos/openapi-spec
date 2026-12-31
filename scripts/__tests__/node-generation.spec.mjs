import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';

const { default: node } = await tsImport('../../oagen.node.config.ts', import.meta.url);
const { default: shared } = await tsImport('../../oagen.config.ts', import.meta.url);

test('Node stays out of workflow SDK generation', () => {
  const matrix = JSON.parse(readFileSync(new URL('../../.github/sdk-matrix.json', import.meta.url), 'utf8'));
  assert.ok(matrix.length);
  assert.ok(matrix.every(({ language, sdk_repo }) => language !== 'node' && sdk_repo !== 'workos/workos-node'));
});

test('Node uses the shared spec without adding request or timestamp overrides', () => {
  const input = {
    paths: {
      '/user_management/authenticate': { post: {} },
      '/organizations': { post: {} },
    },
    components: { schemas: {
      UpdateOrganizationDto: { properties: { stripe_customer_id: { type: 'string' } } },
      GenerateLinkDto: { properties: {} },
      ConnectedAccount: { properties: { created_at: { type: 'string' } } },
    } },
  };
  const resolved = node.transformSpec(structuredClone(input));
  assert.deepEqual(resolved, shared.transformSpec(structuredClone(input)));
  assert.ok(resolved.paths['/user_management/authenticate'].post);
  assert.equal(resolved.paths['/organizations'].post.parameters, undefined);
  const schemas = resolved.components.schemas;
  assert.equal(schemas.GenerateLinkDto.properties.intent_options, undefined);
  assert.equal(schemas.UpdateOrganizationDto.properties.stripe_customer_id.type, 'string');
  assert.deepEqual(schemas.ConnectedAccount.properties.created_at, { type: 'string' });
});

test('Node keeps public names and discovers generated services from the SDK', () => {
  const options = node.emitterOptions.node;
  assert.ok(!('ownedServices' in options));
  assert.ok(!('transportGeneratesIdempotencyKeys' in options));
  assert.ok(options.adoptMissingServices);
  assert.ok(!('handOwnedTypes' in options));
  assert.equal(node.schemaNameTransform('Flag'), 'FeatureFlag');
  assert.equal(shared.schemaNameTransform('Flag'), 'Flag');
  assert.equal(node.fieldHints.Connection.connection_type, 'type');
  assert.equal(node.modelHints.ListMetadata, 'Vault');
  assert.equal(node.schemaNameTransform('ClientApiTokenDto'), 'ClientApiTokenRequest');
  assert.equal(node.schemaNameTransform('WidgetSessionTokenDto'), 'WidgetSessionTokenRequest');
});

test('Node inherits the shortened compromised-password error schema name', () => {
  const schema = 'CompromisedPasswordRemediationRequiredErrorBodyWithCanSetPasswordInlinePendingAuthenticationTokenUser';
  const name = 'CompromisedPasswordRemediationRequiredErrorBody';
  assert.equal(shared.schemaNameTransform(schema), name);
  assert.equal(node.schemaNameTransform(schema), name);
});
