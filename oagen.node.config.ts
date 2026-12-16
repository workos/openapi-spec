import type { OagenConfig } from "@workos/oagen";
import config from "./oagen.config.js";
import { schemaNameTransform, transformSpec } from "./src/policy/index.js";

interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  oneOf?: Schema[];
  required?: string[];
  $ref?: string;
}

interface Operation {
  "x-mutually-exclusive-body-groups"?: unknown;
  parameters?: Array<{ in: string; name: string; schema: Schema }>;
}

// These are public names in workos-node. Other SDKs keep the shared policy.
export default {
  ...config,
  transformSpec(document) {
    const spec = transformSpec(document);
    const paths = spec.paths as Record<string, Record<string, Operation>>;
    // Node chooses a grant, applies PKCE, and seals sessions in the SDK.
    // Keep its grant wrappers together with the hand-written token exchange.
    if (paths?.["/user_management/authenticate"]) {
      delete paths["/user_management/authenticate"].post;
    }
    // Keep the idempotencyKey option on SDK methods that already forward it.
    for (const path of [
      "/organizations",
      "/organizations/{organizationId}/api_keys",
      "/user_management/users/{userId}/api_keys",
      "/audit_logs/actions/{actionName}/schemas",
    ]) {
      const post = paths?.[path]?.post;
      if (!post) continue;
      const parameters = (post.parameters ??= []);
      if (
        !parameters.some((p) => p.in === "header" && p.name.toLowerCase() === "idempotency-key")
      ) {
        parameters.push({ in: "header", name: "idempotency-key", schema: { type: "string" } });
      }
    }
    // The SDK accepts null to unlink the Stripe customer on an update.
    const schemas = (spec.components as { schemas?: Record<string, Schema> })?.schemas;
    const stripeId = schemas?.UpdateOrganizationDto?.properties?.stripe_customer_id;
    if (stripeId?.type === "string") stripeId.type = ["string", "null"];
    // The shipped update method uses the named retention period variant.
    const retention = schemas?.UpdateAuditLogsRetentionDto?.oneOf?.find(
      (s) => s.properties?.retention_period,
    );
    if (schemas && retention) {
      schemas.UpdateAuditLogsRetentionDto = retention;
      const update = paths?.["/organizations/{id}/audit_logs_retention"]?.put;
      if (update) delete update["x-mutually-exclusive-body-groups"];
    }

    // Keep forwarding the existing SSO portal options until the API describes them.
    const link = schemas?.GenerateLinkDto?.properties;
    if (schemas && link && !link.intent_options) {
      link.intent_options = { $ref: "#/components/schemas/IntentOptionsDto" };
      schemas.IntentOptionsDto ??= {
        type: "object",
        properties: { sso: { $ref: "#/components/schemas/SSOIntentOptionsDto" } },
        required: ["sso"],
      };
      schemas.SSOIntentOptionsDto ??= {
        type: "object",
        properties: { bookmark_slug: { type: "string" }, provider_type: { type: "string" } },
      };
    }
    return spec;
  },
  fieldHints: {
    ...config.fieldHints,
    Connection: { connection_type: "type" },
  },
  schemaNameTransform(name: string) {
    if (name === "Flag") return "FeatureFlag";
    if (name === "FlagList") return "FeatureFlagList";
    return schemaNameTransform(name);
  },
} satisfies OagenConfig;
