/**
 * Matimo MCP Server — public API
 *
 * Usage:
 *   import { MCPServer, createMCPServer } from '@matimo/core/mcp';
 *
 *   // One-liner
 *   const server = await createMCPServer({ transport: 'stdio' });
 *
 *   // Or with full control
 *   const server = new MCPServer({ transport: 'http', port: 3000 });
 *   await server.start();
 */

// MCP Server
export { MCPServer, createMCPServer } from './mcp-server.js';
export type { MCPServerOptions } from './mcp-server.js';
export { DEFAULT_MAX_BODY_BYTES } from './http-hardening.js';

// Tool converter
export {
  convertParametersToMcpSchema,
  toolToMcpRegistration,
  extractAuthPlaceholders,
} from './tool-converter.js';

// Secret resolvers
export {
  // Types
  type SecretResolver,
  type SecretResolverConfig,
  type SecretResolverChainConfig,
  type EnvResolverConfig,
  type DotenvResolverConfig,
  type VaultResolverConfig,
  type AwsSecretsManagerResolverConfig,
  // Implementations
  EnvSecretResolver,
  DotenvSecretResolver,
  VaultSecretResolver,
  type VaultResolverOptions,
  AwsSecretsManagerResolver,
  type AwsResolverOptions,
  // Chain
  SecretResolverChain,
  createResolverChain,
} from './secrets/index.js';

// MCP client governance — govern a third-party MCP server's tools
export { GovernedMcpClient, governMcpClient, classifyMcpToolRisk } from './client-governance.js';
export type {
  McpClientLike,
  McpToolInfo,
  GovernedMcpClientOptions,
  McpGovernanceEvent,
} from './client-governance.js';
