import { z } from 'zod';
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import type { Parameter, ToolDefinition as PublicToolDefinition } from './types.js';

/**
 * Core Zod validation schemas for all Matimo tool properties.
 * These schemas ensure YAML tools conform to the spec on load.
 */

// Recursive parameter shape, used for items/properties sub-schemas where a
// description is optional, the parent array/object parameter's own
// description already documents the field.
// Recursive (items/properties reference this schema itself), so it needs
// z.lazy() plus an explicit type annotation, see Zod's recursive-schema pattern.
const ParameterShapeSchema: z.ZodType<Parameter> = z.lazy(() =>
  z.object({
    type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
    description: z.string().optional(),
    required: z.boolean().optional(),
    enum: z.array(z.any()).optional(),
    pattern: z.string().optional(),
    default: z.any().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    examples: z.array(z.any()).optional(),
    items: ParameterShapeSchema.optional(),
    properties: z.record(z.string(), ParameterShapeSchema).optional(),
  })
);

// Top-level tool parameters (the values of a tool's `parameters:` map) must
// carry their own description; nested items/properties may omit theirs (see
// ParameterShapeSchema above).
export const ParameterSchema: z.ZodType<Parameter> = ParameterShapeSchema.refine(
  (param) => typeof param.description === 'string' && param.description.length > 0,
  { message: 'description is required', path: ['description'] }
);

export type { Parameter };

// Authentication configuration
export const AuthConfigSchema = z.object({
  type: z.enum(['none', 'api_key', 'basic', 'bearer', 'oauth2', 'custom']).optional(),
  location: z.enum(['header', 'query', 'body']).optional(),
  name: z.string().optional(),
  provider: z.string().optional(),
  required: z.boolean().optional(),
  /**
   * For type: basic, name of the environment variable holding the HTTP Basic Auth username.
   * HttpExecutor will read this env var and the password_env var, base64-encode them as
   * "username:password", and inject `Authorization: Basic <encoded>` automatically.
   * This eliminates the need for developers to pre-compute a base64 credential string.
   */
  username_env: z.string().optional(),
  /**
   * For type: basic, name of the environment variable holding the HTTP Basic Auth password.
   * Used together with username_env to build the Authorization header automatically.
   */
  password_env: z.string().optional(),
});

export type AuthConfig = z.infer<typeof AuthConfigSchema>;

// Execution configuration (command, HTTP, or function)
export const ExecutionConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('command'),
    command: z.string(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    shell: z.boolean().optional(),
    timeout: z.number().optional(),
  }),
  z.object({
    type: z.literal('http'),
    method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.unknown().optional(),
    query_params: z.record(z.string(), z.string()).optional(),
    allowed_hosts: z.array(z.string()).optional(),
    parameter_encoding: z
      .array(
        z.object({
          source: z.array(z.string()),
          target: z.string(),
          encoding: z.string(),
          options: z.record(z.string(), z.unknown()).optional(),
        })
      )
      .optional(),
    timeout: z.number().optional(),
  }),
  z.object({
    type: z.literal('function'),
    code: z.string(),
    timeout: z.number().optional(),
  }),
]);

export type ExecutionConfig = z.infer<typeof ExecutionConfigSchema>;

// Output schema for validation
// Aligned with TypeScript interface: type should be one of the known types (or unknown string for extensibility)

// Recursive property schema, validates that each property value in output_schema.properties
// is a valid schema object (not a raw primitive).
const OutputPropertySchema: z.ZodType = z.lazy(() =>
  z.object({
    type: z
      .union([
        z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']),
        z.string(),
        z.array(z.string()), // Allow nullable arrays: [string, "null"]
      ])
      .optional(),
    description: z.string().optional(),
    properties: z.record(z.string(), OutputPropertySchema).optional(),
    items: OutputPropertySchema.optional(),
    required: z.array(z.string()).optional(),
    enum: z.array(z.unknown()).optional(),
  })
);

export const OutputSchemaSchema = z.object({
  type: z
    .union([
      z.enum(['string', 'number', 'boolean', 'array', 'object']),
      z.string(), // Allow other custom types for extensibility
    ])
    .optional(),
  properties: z.record(z.string(), OutputPropertySchema).optional(),
  required: z.array(z.string()).optional(),
  description: z.string().optional(),
  /**
   * Opt-in per-tool cap (in UTF-8 bytes) on a tool's serialized response
   * size, enforced by applyResponseSizeGuardrail() in matimo-instance.ts.
   * Overrides the instance-level `defaultMaxResponseSize` option and the
   * built-in DEFAULT_MAX_RESPONSE_SIZE_BYTES fallback for this tool only.
   */
  max_response_size: z.number().positive().optional(),
});

export type OutputSchema = z.infer<typeof OutputSchemaSchema>;

// Error handling configuration
export const ErrorHandlingSchema = z.object({
  retry: z.number().optional(),
  backoff_type: z.enum(['linear', 'exponential', 'fixed']).optional(),
  initial_delay_ms: z.number().optional(),
  max_delay_ms: z.number().optional(),
});

export type ErrorHandling = z.infer<typeof ErrorHandlingSchema>;

// Rate limiting configuration
export const RateLimitingSchema = z.object({
  enabled: z.boolean().optional(),
  requests_per_minute: z.number().optional(),
  burst_size: z.number().optional(),
  quota_per_hour: z.number().optional(),
});

export type RateLimiting = z.infer<typeof RateLimitingSchema>;

// Diff-preview declaration: summary template and/or code hook (policy/preview.ts)
export const PreviewDeclarationSchema = z
  .object({
    summary: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
  })
  .refine((preview) => Boolean(preview.summary || preview.code), {
    message: 'preview must declare summary and/or code',
  });

// Undo/compensating-action declaration: exactly one of tool / code
export const UndoDeclarationSchema = z
  .object({
    tool: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
    params: z.record(z.string(), z.string()).optional(),
    description: z.string().optional(),
  })
  .refine((undo) => Boolean(undo.tool) !== Boolean(undo.code), {
    message: 'undo must declare exactly one of tool or code',
  })
  .refine((undo) => !(undo.code && undo.params !== undefined), {
    message: 'undo params only apply to a compensating tool, not a code hook',
  });

// Complete tool definition
export const ToolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  version: z.string(),
  parameters: z.record(z.string(), ParameterSchema).optional(),
  execution: ExecutionConfigSchema,
  authentication: AuthConfigSchema.optional(),
  output_schema: OutputSchemaSchema.optional(),
  error_handling: ErrorHandlingSchema.optional(),
  rate_limiting: RateLimitingSchema.optional(),
  requires_approval: z.boolean().optional(),
  require_any_of: z.array(z.string()).min(1).optional(),
  risk: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  examples: z
    .array(
      z.object({
        name: z.string(),
        params: z.record(z.string(), z.unknown()),
        description: z.string().optional(),
      })
    )
    .optional(),
  deprecated: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  deprecation_message: z.string().optional(),
  status: z.enum(['draft', 'approved', 'deprecated']).optional(),
  preview: PreviewDeclarationSchema.optional(),
  undo: UndoDeclarationSchema.optional(),
  // _definitionPath: z.string().optional(), // Internal use for tracking source file path
});

export type ToolDefinition = z.infer<typeof ToolDefinitionSchema> & {
  /**
   * Internal metadata indicating where this tool definition was loaded from.
   * Not part of the external schema; added programmatically after validation.
   */
  _definitionPath?: string;
};

// export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

/**
 * Build-time guard: every field this schema accepts must also be on the
 * public `ToolDefinition` interface in core/types.ts. When one is missing,
 * `pnpm build` fails here naming it.
 */
type AssertNoMissingFields<Missing extends never> = Missing;
export type ToolDefinitionFieldsInSync = AssertNoMissingFields<
  Exclude<keyof ToolDefinition, keyof PublicToolDefinition>
>;

// OAuth2 provider endpoints schema
export const OAuth2EndpointsSchema = z.object({
  authorizationUrl: z.string().url(),
  tokenUrl: z.string().url(),
  revokeUrl: z.string().url().optional(),
});

export type OAuth2Endpoints = z.infer<typeof OAuth2EndpointsSchema>;

// Provider definition schema
export const ProviderDefinitionSchema = z.object({
  name: z.string(),
  type: z.literal('provider'),
  version: z.string(),
  description: z.string().optional(),
  provider: z.object({
    name: z.string(),
    displayName: z.string().optional(),
    endpoints: OAuth2EndpointsSchema,
    defaultScopes: z.array(z.string()).optional(),
    documentation: z.string().url().optional(),
    learnMore: z.string().url().optional(),
  }),
});

export type ProviderDefinition = z.infer<typeof ProviderDefinitionSchema>;

/**
 * YAML frontmatter for a SKILL.md file. Runtime counterpart to the
 * `SkillFrontmatter` interface in `core/types.ts`, used by `SkillLoader` to
 * validate frontmatter on load, and exported here (rather than kept private
 * inside `skill-loader.ts`) so external validation, a host platform checking
 * a `SkillDefinition` before calling `registerSkill()`, for example, can
 * reuse the exact same rules tool definitions get via `ToolDefinitionSchema`.
 */
export const SkillFrontmatterSchema = z.object({
  name: z.string().min(1, 'name is required'),
  description: z.string().min(1, 'description is required').max(1024),
  version: z.string().optional(),
  license: z.string().optional(),
  compatibility: z.string().max(500).optional(),
  'allowed-tools': z.union([z.string(), z.array(z.string())]).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

export type SkillFrontmatterZod = z.infer<typeof SkillFrontmatterSchema>;

/**
 * Validate a tool definition against the schema
 * Provides detailed error messages for validation failures
 *
 * @param tool - Tool definition to validate
 * @returns Validated tool definition
 * @throws {Error} If validation fails with detailed error information
 *
 * @example
 * ```typescript
 * import { getGlobalMatimoLogger } from '../logging.js';
 *
 * try {
 *   const tool = validateToolDefinition(parsedYAML);
 * } catch (error) {
 *   const logger = getGlobalMatimoLogger();
 *   logger.error('Invalid tool definition', {
 *     details: error.message
 *   });
 *   throw error;
 * }
 * ```
 */
export function validateToolDefinition(tool: unknown): ToolDefinition {
  const result = ToolDefinitionSchema.safeParse(tool);

  if (!result.success) {
    // Format detailed error messages from Zod v4
    const errors = result.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
        return `  • ${path}: ${issue.message} (${issue.code})`;
      })
      .join('\n');

    throw new MatimoError(`Tool schema validation failed:\n${errors}`, ErrorCode.INVALID_SCHEMA, {
      issues: result.error.issues,
    });
  }

  return result.data;
}

/**
 * Validate a provider definition against the schema
 * Provides detailed error messages for validation failures
 *
 * @param provider - Provider definition to validate
 * @returns Validated provider definition
 * @throws {MatimoError} If validation fails with detailed error information
 */
export function validateProviderDefinition(provider: unknown): ProviderDefinition {
  const result = ProviderDefinitionSchema.safeParse(provider);

  if (!result.success) {
    // Format detailed error messages from Zod v4
    const errors = result.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
        return `  • ${path}: ${issue.message} (${issue.code})`;
      })
      .join('\n');

    throw new MatimoError(
      `Provider schema validation failed:\n${errors}`,
      ErrorCode.INVALID_SCHEMA,
      {
        issues: result.error.issues,
      }
    );
  }

  return result.data;
}
