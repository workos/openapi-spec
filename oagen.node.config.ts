import type { OagenConfig } from "@workos/oagen";
import config from "./oagen.config.js";
import { schemaNameTransform } from './src/policy/index.js';

// Preserve public SDK names without changing the published API shape.
export default {
  ...config,
  // Vault returns an unwrapped version list and owns its metadata type.
  modelHints: { ...config.modelHints, ListMetadata: "Vault" },
  fieldHints: {
    ...config.fieldHints,
    Connection: { connection_type: "type" },
  },
  schemaNameTransform(name: string) {
    // Keep the request wire type distinct from the token response.
    if (name === "ClientApiTokenDto") return "ClientApiTokenRequest";
    if (name === "WidgetSessionTokenDto") return "WidgetSessionTokenRequest";
    if (name === "Flag") return "FeatureFlag";
    if (name === "FlagList") return "FeatureFlagList";
    return schemaNameTransform(name);
  },
} satisfies OagenConfig;
