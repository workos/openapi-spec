import type { OperationHint } from './types.js';

/**
 * Per-operation overrides for the operation resolver. Keyed by `"METHOD /path"`.
 * Only operations that need overrides are listed; the algorithm handles the rest.
 */
export const operationHints: Record<string, OperationHint> = {
  // -- Radar --------------------------------------------------------------------
  'POST /radar/lists/{type}/{action}': { name: 'add_list_entry' },
  'DELETE /radar/lists/{type}/{action}': { name: 'remove_list_entry' },

  // -- Pipes / Data Integrations ------------------------------------------------
  // Token fetch is a POST (the verb heuristic would derive `create…`), but the
  // published SDK exposes it as `getAccessToken`. Preserve that name.
  // NB: `transformSpec` renames this endpoint's path param `slug` -> `provider`,
  // so the key here uses `{provider}` to match the post-transform path.
  'POST /data-integrations/{provider}/token': { name: 'get_access_token' },
  // The verb heuristic would derive `create_finish`; name it after the action.
  'POST /data-integrations/finish': { name: 'finish_connection' },
  'GET /organizations/{organizationId}/data_integration_configurations': {
    mountOn: 'Pipes',
  },
  'PUT /organizations/{organizationId}/data_integration_configurations/{slug}': {
    mountOn: 'Pipes',
  },

  // -- SSO ----------------------------------------------------------------------
  'GET /sso/authorize': {
    name: 'get_authorization_url',
    defaults: { response_type: 'code' },
    inferFromClient: ['client_id'],
    urlBuilder: true,
  },
  'GET /sso/logout': { name: 'get_logout_url', urlBuilder: true },
  'GET /sso/profile': { name: 'get_profile' },
  'POST /sso/token': {
    name: 'get_profile_and_token',
    defaults: { grant_type: 'authorization_code' },
    inferFromClient: ['client_id', 'client_secret'],
  },

  // -- SSO / JWKS (mounted on UserManagement via mountRules) --------------------
  'GET /sso/jwks/{clientId}': { name: 'get_jwks' },

  // -- User Management -- auth --------------------------------------------------
  'GET /user_management/authorize': {
    name: 'get_authorization_url',
    defaults: { response_type: 'code' },
    inferFromClient: ['client_id'],
    urlBuilder: true,
  },
  'GET /user_management/sessions/logout': { name: 'get_logout_url', urlBuilder: true },

  // -- User Management -- AuthKit settings --------------------------------------
  // An environment has one settings object. The path ends in a plural word, so
  // the verb heuristic would derive `list_settings`.
  'GET /user_management/settings': { name: 'get_settings' },

  // -- Admin Portal -------------------------------------------------------------
  'POST /portal/generate_link': { name: 'generate_link' },
  'POST /portal/revoke_link': { name: 'revoke_link' },

  // -- Agents -- disambiguate co-mounted validate operations --------------------
  // `Agents*` folds every agents sub-service onto one service, so both
  // `.../tokens/validate` and `/agents/credentials/validate` derive
  // `create_validate` and collide in assertUniqueResolvedMethods. Rename the
  // blueprint-token one: `/agents/credentials/validate` already ships as
  // `create_validate`, and renaming that would break every released SDK. Pairs
  // with `create_blueprint_token` from `POST /agents/blueprints/{id}/tokens`.
  'POST /agents/blueprints/{agent_blueprint_id}/tokens/validate': {
    name: 'validate_blueprint_token',
  },

  // -- Feature Flags -- disambiguate co-mounted list operations -----------------
  'GET /organizations/{organizationId}/feature-flags': { name: 'list_organization_feature_flags' },
  'GET /user_management/users/{userId}/feature-flags': { name: 'list_user_feature_flags' },

  // -- Organizations -- authorized applications (mounted on Organizations) ------
  'GET /organizations/{organization_id}/authorized_applications': {
    name: 'list_authorized_applications',
  },

  // -- IT contacts (mounted on Organizations) -----------------------------------
  // Drop the `organization` prefix the path would otherwise produce, and name
  // the invite/revoke sub-resources after the action.
  'GET /organizations/{organization_id}/it_contacts': { name: 'list_it_contacts' },
  'POST /organizations/{organization_id}/it_contacts': { name: 'create_it_contact' },
  'DELETE /organizations/{organization_id}/it_contacts/{contact_id}': {
    name: 'delete_it_contact',
  },
  'POST /organizations/{organization_id}/it_contacts/{contact_id}/invite': {
    name: 'invite_it_contact',
  },
  'POST /organizations/{organization_id}/it_contacts/{contact_id}/revoke': {
    name: 'revoke_it_contact',
  },

  // -- External ID lookups (not derivable from path) ----------------------------
  'GET /organizations/external_id/{external_id}': { name: 'get_organization_by_external_id' },
  'GET /user_management/users/external_id/{external_id}': { name: 'get_user_by_external_id' },

  // -- Authorization -- environment-scoped roles --------------------------------
  'GET /authorization/roles': { name: 'list_environment_roles' },
  'POST /authorization/roles': { name: 'create_environment_role' },
  'GET /authorization/roles/{slug}': { name: 'get_environment_role' },
  'PATCH /authorization/roles/{slug}': { name: 'update_environment_role' },
  'PUT /authorization/roles/{slug}/permissions': {
    name: 'set_environment_role_permissions',
  },
  'POST /authorization/roles/{slug}/permissions': {
    name: 'add_environment_role_permission',
  },

  // -- Authorization -- environment-scoped default role (singular fetch, set semantics)
  'GET /authorization/roles/default_role': {
    name: 'get_environment_default_role',
  },
  'PUT /authorization/roles/default_role': {
    name: 'set_environment_default_role',
  },

  // -- Authorization -- singularized/shortened names ----------------------------
  'POST /authorization/permissions': { name: 'create_permission' },
  'POST /authorization/resources': { name: 'create_resource' },
  'POST /authorization/organization_memberships/{organization_membership_id}/check': {
    name: 'check',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/resources': {
    name: 'list_resources_for_membership',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/resources/{resource_id}/permissions': {
    name: 'list_effective_permissions',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/resources/{resource_type_slug}/{external_id}/permissions':
  {
    name: 'list_effective_permissions_by_external_id',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/role_assignments': {
    name: 'list_role_assignments',
  },
  'POST /authorization/organization_memberships/{organization_membership_id}/role_assignments': {
    name: 'assign_role',
  },
  'DELETE /authorization/organization_memberships/{organization_membership_id}/role_assignments': {
    name: 'remove_role',
  },
  'DELETE /authorization/organization_memberships/{organization_membership_id}/role_assignments/{role_assignment_id}': {
    name: 'remove_role_assignment',
  },
  'PATCH /authorization/organization_memberships/{organization_membership_id}/role_assignments': {
    name: 'update_role_assignments',
  },
  'PATCH /authorization/groups/{group_id}/role_assignments': {
    name: 'patch_group_role_assignments',
  },
  'POST /authorization/organizations/{organizationId}/roles': {
    name: 'create_organization_role',
  },

  // -- Authorization -- org-scoped default role (singular fetch, set semantics) -
  'GET /authorization/organizations/{organizationId}/default_role': {
    name: 'get_organization_default_role',
  },
  'PUT /authorization/organizations/{organizationId}/default_role': {
    name: 'set_organization_default_role',
  },

  // -- Authorization -- org-scoped role permissions (prefer established SDK names)
  'PUT /authorization/organizations/{organizationId}/roles/{slug}/permissions': {
    name: 'set_organization_role_permissions',
  },
  'POST /authorization/organizations/{organizationId}/roles/{slug}/permissions': {
    name: 'add_organization_role_permission',
  },
  'DELETE /authorization/organizations/{organizationId}/roles/{slug}/permissions/{permissionSlug}': {
    name: 'remove_organization_role_permission',
  },

  // -- Authorization -- resources by external ID (prefer established SDK names)
  'GET /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}': {
    name: 'get_resource_by_external_id',
  },
  'PATCH /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}': {
    name: 'update_resource_by_external_id',
  },
  'DELETE /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}': {
    name: 'delete_resource_by_external_id',
  },

  // -- Authorization -- memberships for resource by external ID -----------------
  'GET /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}/organization_memberships': {
    name: 'list_memberships_for_resource_by_external_id',
  },

  // -- Authorization -- role assignments for resource by external ID ------------
  'GET /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}/role_assignments': {
    name: 'list_role_assignments_for_resource_by_external_id',
  },

  // -- Authorization -- env-scoped resource memberships -------------------------
  'GET /authorization/resources/{resource_id}/organization_memberships': { name: 'list_memberships_for_resource' },

  // -- Authorization -- env-scoped resource role assignments --------------------
  'GET /authorization/resources/{resource_id}/role_assignments': { name: 'list_role_assignments_for_resource' },

  // -- User Management -- singularized/shortened names --------------------------
  'POST /user_management/users': { name: 'create_user' },
  'POST /user_management/invitations': { name: 'send_invitation' },
  'GET /user_management/invitations/by_token/{token}': {
    name: 'find_invitation_by_token',
  },
  'POST /user_management/users/{id}/email_verification/send': {
    name: 'send_verification_email',
  },
  'POST /user_management/users/{id}/email_verification/confirm': {
    name: 'verify_email',
  },
  'POST /user_management/password_reset': { name: 'reset_password' },
  'POST /user_management/password_reset/confirm': {
    name: 'confirm_password_reset',
  },
  'GET /user_management/users/{id}/sessions': { name: 'list_sessions' },
  'GET /user_management/users/{id}/identities': { name: 'get_user_identities' },
  'POST /user_management/cors_origins': { name: 'create_cors_origin' },
  'POST /user_management/redirect_uris': { name: 'create_redirect_uri' },

  // -- Organizations -- singularized names --------------------------------------
  'POST /organizations': { name: 'create_organization' },

  // -- Directory Sync -- shortened names ----------------------------------------
  'GET /directory_groups': { name: 'list_groups' },
  'GET /directory_groups/{id}': { name: 'get_group' },
  'GET /directory_users': { name: 'list_users' },
  'GET /directory_users/{id}': { name: 'get_user' },
  // Directory-scoped successors of the flat routes above. The noun has to
  // follow the resource, not the verb: emitters that trim the mount noun
  // from method names (Go, .NET, Kotlin, iOS) turn `list_directory_users`
  // into `ListUsers`, which is the flat route's method, and the flat method
  // is silently dropped. `ListUsersForDirectory` keeps both.
  'GET /directories/{directoryId}/groups': { name: 'list_groups_for_directory' },
  'GET /directories/{directoryId}/groups/{groupId}': { name: 'get_group_for_directory' },
  'GET /directories/{directoryId}/users': { name: 'list_users_for_directory' },
  'GET /directories/{directoryId}/users/{userId}': { name: 'get_user_for_directory' },
  // The verb heuristic derives `create_directory_sync`. This hint names the
  // operation after the action.
  'POST /directories/{id}/sync': { name: 'sync_directory' },

  // -- Audit Logs -- singularized names -----------------------------------------
  'POST /audit_logs/events': { name: 'create_event' },
  'POST /audit_logs/exports': { name: 'create_export' },
  'POST /audit_logs/actions/{actionName}/schemas': { name: 'create_schema' },

  // -- Feature Flags -- match SDK conventions -----------------------------------
  'POST /feature-flags/{slug}/targets/{resourceId}': { name: 'add_flag_target' },
  'DELETE /feature-flags/{slug}/targets/{resourceId}': {
    name: 'remove_flag_target',
  },

  // -- Organizations -- audit log config (singular fetch, not a list) -----------
  'GET /organizations/{id}/audit_log_configuration': {
    name: 'get_audit_log_configuration',
  },

  // -- Organizations -- audit logs retention (mounted on AuditLogs) -------------
  'GET /organizations/{id}/audit_logs_retention': {
    name: 'get_organization_audit_logs_retention',
    mountOn: 'AuditLogs',
  },
  'PUT /organizations/{id}/audit_logs_retention': { mountOn: 'AuditLogs' },

  // -- Union split: POST /user_management/authenticate (10 variants) ------------
  'POST /user_management/authenticate': {
    split: [
      {
        name: 'authenticate_with_password',
        targetVariant: 'PasswordSessionAuthenticateRequest',
        defaults: { grant_type: 'password' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: [
          'email',
          'password',
          'invitation_token',
          'ip_address',
          'device_id',
          'user_agent',
          'signals_id',
          'radar_auth_attempt_id',
        ],
        optionalParams: [
          'invitation_token',
          'ip_address',
          'device_id',
          'user_agent',
          'signals_id',
          'radar_auth_attempt_id',
        ],
      },
      {
        name: 'authenticate_with_code',
        targetVariant: 'AuthorizationCodeSessionAuthenticateRequest',
        defaults: { grant_type: 'authorization_code' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['code', 'code_verifier', 'invitation_token', 'ip_address', 'device_id', 'user_agent', 'signals_id'],
        optionalParams: ['code_verifier', 'invitation_token', 'ip_address', 'device_id', 'user_agent', 'signals_id'],
      },
      {
        name: 'authenticate_with_refresh_token',
        targetVariant: 'RefreshTokenSessionAuthenticateRequest',
        defaults: { grant_type: 'refresh_token' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['refresh_token', 'organization_id', 'ip_address', 'device_id', 'user_agent'],
        optionalParams: ['organization_id', 'ip_address', 'device_id', 'user_agent'],
      },
      {
        name: 'authenticate_with_magic_auth',
        targetVariant: 'MagicAuthCodeSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:workos:oauth:grant-type:magic-auth:code' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['code', 'email', 'invitation_token', 'ip_address', 'device_id', 'user_agent', 'radar_auth_attempt_id'],
        optionalParams: ['invitation_token', 'ip_address', 'device_id', 'user_agent', 'radar_auth_attempt_id'],
      },
      {
        name: 'authenticate_with_email_verification',
        targetVariant: 'EmailVerificationCodeSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:workos:oauth:grant-type:email-verification:code' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['code', 'pending_authentication_token', 'ip_address', 'device_id', 'user_agent'],
        optionalParams: ['ip_address', 'device_id', 'user_agent'],
      },
      {
        name: 'authenticate_with_totp',
        targetVariant: 'MFATotpSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:workos:oauth:grant-type:mfa-totp' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: [
          'code',
          'pending_authentication_token',
          'authentication_challenge_id',
          'ip_address',
          'device_id',
          'user_agent',
        ],
        optionalParams: ['ip_address', 'device_id', 'user_agent'],
      },
      {
        name: 'authenticate_with_organization_selection',
        targetVariant: 'OrganizationSelectionSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:workos:oauth:grant-type:organization-selection' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: ['pending_authentication_token', 'organization_id', 'ip_address', 'device_id', 'user_agent'],
        optionalParams: ['ip_address', 'device_id', 'user_agent'],
      },
      {
        name: 'authenticate_with_device_code',
        targetVariant: 'DeviceCodeSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
        inferFromClient: ['client_id'],
        exposedParams: ['device_code', 'ip_address', 'device_id', 'user_agent'],
        optionalParams: ['ip_address', 'device_id', 'user_agent'],
      },
      // NB: the two Radar challenge variants below are brand-new inline oneOf
      // branches. Their targetVariant names are the synthesized IR model names
      // (grant_type const → PascalCase, then the `Urn…OAuthGrantType` prefix
      // strip in transforms.ts); confirmed against a fresh regen. If the model
      // name ever drifts the wrapper silently marks every param required, so
      // re-verify these two names after any authenticate-schema change.
      {
        name: 'authenticate_with_radar_email_challenge',
        targetVariant: 'RadarEmailChallengeCodeSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:workos:oauth:grant-type:radar-email-challenge:code' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: [
          'code',
          'radar_challenge_id',
          'pending_authentication_token',
          'ip_address',
          'device_id',
          'user_agent',
        ],
        optionalParams: ['ip_address', 'device_id', 'user_agent'],
      },
      {
        name: 'authenticate_with_radar_sms_challenge',
        targetVariant: 'RadarSmsChallengeCodeSessionAuthenticateRequest',
        defaults: { grant_type: 'urn:workos:oauth:grant-type:radar-sms-challenge:code' },
        inferFromClient: ['client_id', 'client_secret'],
        exposedParams: [
          'code',
          'verification_id',
          'phone_number',
          'pending_authentication_token',
          'ip_address',
          'device_id',
          'user_agent',
        ],
        optionalParams: ['ip_address', 'device_id', 'user_agent'],
      },
    ],
  },

  // -- Union split: POST /connect/applications (2 variants) ---------------------
  'POST /connect/applications': {
    split: [
      {
        name: 'create_oauth_application',
        targetVariant: 'CreateOAuthApplication',
        defaults: { application_type: 'oauth' },
        exposedParams: [
          'name',
          'is_first_party',
          'description',
          'scopes',
          'redirect_uris',
          'uses_pkce',
          'organization_id',
        ],
      },
      {
        name: 'create_m2m_application',
        targetVariant: 'CreateM2MApplication',
        defaults: { application_type: 'm2m' },
        exposedParams: ['name', 'organization_id', 'description', 'scopes'],
      },
    ],
  },
};
