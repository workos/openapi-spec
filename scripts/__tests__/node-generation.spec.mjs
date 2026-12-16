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

test('Node keeps its own model names and authentication implementation', () => {
  const spec = {
    paths: {
      '/user_management/authenticate': { post: {} },
      '/organizations': { post: {} },
    },
    components: { schemas: {
      UpdateOrganizationDto: { properties: { stripe_customer_id: { type: 'string' } } },
      GenerateLinkDto: { properties: {} },
    } },
  };
  const sharedSpec = shared.transformSpec(structuredClone(spec));
  const nodeSpec = node.transformSpec(structuredClone(spec));
  assert.ok(sharedSpec.paths['/user_management/authenticate'].post);
  assert.equal(nodeSpec.paths['/user_management/authenticate'].post, undefined);
  assert.equal(node.schemaNameTransform('Flag'), 'FeatureFlag');
  assert.equal(shared.schemaNameTransform('Flag'), 'Flag');
  assert.equal(node.fieldHints.Connection.connection_type, 'type');
  assert.ok(nodeSpec.components.schemas.GenerateLinkDto.properties.intent_options);
  assert.equal(sharedSpec.components.schemas.GenerateLinkDto.properties.intent_options, undefined);
  assert.deepEqual(nodeSpec.components.schemas.UpdateOrganizationDto.properties.stripe_customer_id.type, ['string', 'null']);
  assert.equal(nodeSpec.paths['/organizations'].post.parameters[0].name, 'idempotency-key');
});

test('manual Node generation covers the mounted services and uses SDK retry keys', () => {
  const { ownedServices, transportGeneratesIdempotencyKeys, handOwnedTypes } = node.emitterOptions.node;
  assert.deepEqual([...ownedServices].sort(), [
    'AdminPortal', 'Agents', 'ApiKeys', 'AuditLogs', 'Authorization', 'ClientApi', 'Connect',
    'DirectorySync', 'Events', 'FeatureFlags', 'Groups', 'MultiFactorAuth', 'OrganizationDomains',
    'Organizations', 'OrganizationsIssuerTrusts', 'Pipes', 'PlatformTeams', 'ProtectedResources',
    'Radar', 'SSO', 'UserManagement', 'Vault', 'Webhooks', 'Widgets',
  ]);
  assert.equal(transportGeneratesIdempotencyKeys, true);
  assert.ok(handOwnedTypes.includes('AgentRegistration'));
  assert.equal(node.modelHints.ListMetadata, 'Vault');
  assert.equal(node.schemaNameTransform('ClientApiTokenDto'), 'ClientApiTokenRequest');
  assert.equal(node.schemaNameTransform('WidgetSessionTokenDto'), 'WidgetSessionTokenRequest');
});

test('the Node Pipes overlay keeps wire timestamps unambiguous', () => {
  const properties = {
    createdAt: { type: 'string' }, created_at: { type: 'string' },
    updatedAt: { type: 'string' }, updated_at: { type: 'string' },
    integrationType: { type: 'string' }, integration_type: { type: 'string' },
    credentialsType: { type: 'string' },
  };
  const input = {
    paths: {},
    components: { schemas: {
      DataIntegrationsListResponse: { properties: { data: { items: { properties } } } },
    } },
  };
  const output = node.transformSpec(structuredClone(input));
  const provider = output.components.schemas.DataIntegrationsListResponse.properties.data.items.properties;
  assert.equal(provider.created_at.format, 'date-time');
  assert.equal(provider.updated_at.format, 'date-time');
  assert.equal(provider.createdAt, undefined);
  assert.equal(provider.updatedAt, undefined);
  assert.equal(provider.integrationType, undefined);
  assert.ok(provider.credentialsType);
  assert.ok(shared.transformSpec(input).components.schemas.DataIntegrationsListResponse.properties.data.items.properties.createdAt);
});
