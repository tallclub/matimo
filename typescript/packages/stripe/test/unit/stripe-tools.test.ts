/**
 * Stripe governed write tools: every YAML must validate against the
 * core schema, declare the expected risk, require approval, reference
 * credentials only by env-var placeholder, and match the Python copy
 * byte for byte (TS/Python parity).
 */
import * as fs from 'fs';
import * as path from 'path';
import { validateToolDefinition } from '@matimo/core';
import { validateProviderDefinition } from '../../../core/src/core/schema';

const EXPECTED_RISK: Record<string, string> = {
  stripe_create_refund: 'critical',
  stripe_cancel_subscription: 'high',
  stripe_void_invoice: 'high',
  stripe_create_invoice: 'high',
  stripe_update_customer: 'medium',
  stripe_delete_customer: 'critical',
};
const ENV_VAR = 'MATIMO_STRIPE_API_KEY';
const toolsDir = path.join(__dirname, '../../tools');
const toolNames = fs
  .readdirSync(toolsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

function loadYaml(file: string): Record<string, any> {
  return require('js-yaml').load(fs.readFileSync(file, 'utf8'));
}

describe('stripe provider definition', () => {
  it('validates against the provider schema', () => {
    const def = loadYaml(path.join(__dirname, '../../definition.yaml'));
    expect(() => validateProviderDefinition(def)).not.toThrow();
    expect(def.provider.name).toBe('stripe');
  });
});

describe('stripe tool definitions', () => {
  it('ships exactly the expected governed write tools', () => {
    expect(toolNames).toEqual(Object.keys(EXPECTED_RISK).sort());
  });

  toolNames.forEach((toolName) => {
    describe(toolName, () => {
      const file = path.join(toolsDir, toolName, 'definition.yaml');
      const raw = fs.readFileSync(file, 'utf8');
      const def = loadYaml(file);

      it('validates against the core tool schema', () => {
        expect(() => validateToolDefinition(def)).not.toThrow();
        expect(def.name).toBe(toolName);
      });

      it('is a governed write: expected risk + requires_approval', () => {
        expect(def.risk).toBe(EXPECTED_RISK[toolName]);
        expect(def.requires_approval).toBe(true);
        expect(['POST', 'PUT', 'PATCH', 'DELETE']).toContain(def.execution.method);
        // Writes are not retried automatically (no idempotency key).
        expect(def.error_handling.retry).toBe(0);
      });

      it('references credentials only by env placeholder, never a value', () => {
        expect(def.authentication.notes).toEqual({ env: ENV_VAR });
        expect(raw).toContain(`{${ENV_VAR}}`);
        expect(raw).not.toMatch(/sk_(live|test)_|shpat_|xox[bap]-/);
      });

      it('pins the request host (allowed_hosts)', () => {
        expect(def.execution.allowed_hosts).toEqual(['api.stripe.com']);
      });

      it('matches the Python package copy byte for byte', () => {
        const pyFile = path.join(
          __dirname,
          '../../../../../python/packages/stripe/src/matimo_stripe/tools',
          toolName,
          'definition.yaml'
        );
        expect(fs.readFileSync(pyFile, 'utf8')).toBe(raw);
      });
    });
  });
});
