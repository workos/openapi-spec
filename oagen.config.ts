import type { OagenConfig } from '@workos/oagen';
import { workosEmittersPlugin } from '@workos/oagen-emitters';
import { createRequire } from 'node:module';
import {
  modelHints,
  mountRules,
  nestjsOperationIdTransform,
  operationHints,
  schemaNameTransform,
  transformSpec,
} from './src/policy/index.js';

const require = createRequire(import.meta.url);
const nodeOperationOverrides = require('./operationOverrides.node.json') as Record<
  string,
  {
    methodName?: string;
    mountOn?: string;
    optionsType?: string;
    pathFieldMap?: Record<string, string>;
    responseModel?: string;
    bodyFieldMap?: Record<string, string>;
    returnType?: string;
    returnDataProperty?: string;
    returnTypeImports?: string[];
    returnExpression?: string;
  }
>;

const config: OagenConfig = {
  ...workosEmittersPlugin,
  docUrl: 'https://workos.com/docs',
  // `oagen generate --public-client` drops these request fields from the
  // operations it keeps. A public client (a mobile app) holds no client
  // secret, so the generated authenticate and token methods neither read it
  // from the configuration nor accept it as a parameter.
  publicClientOmitFields: ['client_secret'],
  operationIdTransform: nestjsOperationIdTransform,
  schemaNameTransform,
  operationHints,
  mountRules,
  modelHints,
  emitterOptions: {
    node: {
      // Existing workos-node services remain hand-maintained unless their
      // files were already oagen-managed. Missing generated surfaces are
      // adopted from the spec automatically so new APIs don't require a
      // service-by-service allowlist.
      adoptMissingServices: true,
      // workos-node generates one key per retried write in its HTTP client.
      transportGeneratesIdempotencyKeys: true,
      ownedServices: [
        'Groups', 'Webhooks', 'Radar', 'Connect', 'Vault', 'Widgets', 'Pipes', 'DirectorySync',
        'AdminPortal', 'ApiKeys', 'AuditLogs', 'Authorization', 'Events', 'FeatureFlags',
        'MultiFactorAuth', 'OrganizationDomains', 'Organizations', 'SSO', 'UserManagement',
        'Agents', 'ClientApi', 'OrganizationsIssuerTrusts', 'PlatformTeams', 'ProtectedResources',
      ],
      // DirectorySync exposes custom-attributes generics the OpenAPI spec
      // cannot express (e.g. `DirectoryUserWithGroups<TCustomAttributes>`).
      // Keep these hand-written declarations authoritative: the emitter skips
      // generating them and routes imports/barrel exports to the existing file.
      handOwnedTypes: [
        // SDK generics, authentication helpers and their custom serializers.
        'Profile', 'ProfileResponse', 'AuthenticationFactor', 'AuthenticationFactorResponse', 'AuthenticationFactorType',
        'CreateUser', 'SendRadarSmsChallenge',
        // Membership is shared with Authorization, events and Groups.
        'OrganizationMembership', 'AuthorizationOrganizationMembership',
        // Published Agent types include token grants and JWT claims absent from the spec.
        'AgentBlueprint', 'AgentBlueprintEvent', 'AgentInstance', 'AgentInstanceSession',
        'AgentRegistrationKind', 'AgentRegistrationStatus', 'AgentRegistrationClaim',
        'AgentInstanceType', 'AgentInstanceSessionStatus', 'AgentBlueprintInvocableBy',
        'AgentRegistration', 'AgentToken', 'AgentCredentialValidation', 'ClaimAttemptResponse',
        // The SDK keeps legacy credential expiry dates and discriminated unions.
        'DataIntegrationVendedCredential', 'DataIntegration',
        // Historical control values still appear in existing Radar payloads.
        'RadarStandaloneResponseControl',
        'DefaultCustomAttributes',
        'DirectoryUser',
        'DirectoryUserResponse',
        'DirectoryUserWithGroups',
        'DirectoryUserWithGroupsResponse',
        // Event-payload shapes (directory.* webhook events) the spec does not
        // model; kept in hand-owned event-directory.{interface,serializer}.ts.
        'EventDirectory',
        'EventDirectoryResponse',
      ],
      regenerateOwnedTests: true,
      operationOverrides: nodeOperationOverrides,
      // The spec reports raw directory states (linked/unlinked/...), but the
      // Node SDK has always surfaced linked→active / unlinked→inactive. Generate
      // that translation: the emitter emits the domain type (DirectoryState),
      // the raw-wire companion (DirectoryStateResponse), the wire→domain
      // deserializer, and tests — instead of hand-owning it.
      enumValueRemaps: {
        DirectoryState: { linked: 'active', unlinked: 'inactive' },
      },
    },
  },
  transformSpec,
};
export default config;
