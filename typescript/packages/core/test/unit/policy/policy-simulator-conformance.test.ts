import fs from 'fs';
import path from 'path';
import {
  parseRecordedCalls,
  simulatePolicy,
  type PolicyConfig,
  type SimulationGate,
  type SimulationOutcome,
  type ToolDefinition,
} from '../../../src/index';

/**
 * Cross-SDK conformance: the same fixture is asserted by
 * python/packages/core/tests/unit/test_policy_simulator_conformance.py,
 * so both SDKs must replay recorded calls and audit logs identically.
 */
interface ExpectedResult {
  toolName: string;
  outcome: SimulationOutcome;
  gate: SimulationGate;
  recordedDecision: SimulationOutcome | null;
  changed: boolean | null;
}

interface Scenario {
  name: string;
  policy: PolicyConfig;
  calls: unknown[];
  expected: ExpectedResult[];
  summary: Record<string, number>;
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/policy/policy-simulator.json'),
    'utf8'
  )
) as {
  scenarios: Scenario[];
  auditScenario: {
    policy: PolicyConfig;
    tools: Record<string, ToolDefinition>;
    entries: unknown[];
    expected: ExpectedResult[];
    summary: Record<string, number>;
  };
};

function expectReport(
  report: ReturnType<typeof simulatePolicy>,
  expected: ExpectedResult[],
  summary: Record<string, number>
): void {
  expect(
    report.results.map((r) => ({
      toolName: r.toolName,
      outcome: r.outcome,
      gate: r.gate,
      recordedDecision: r.recordedDecision,
      changed: r.changed,
    }))
  ).toEqual(expected);
  expect(report.summary).toEqual({
    total: summary.total,
    wouldAllow: summary.would_allow,
    wouldRequireApproval: summary.would_require_approval,
    wouldBlock: summary.would_block,
    changed: summary.changed,
    unchanged: summary.unchanged,
    withoutRecordedDecision: summary.without_recorded_decision,
  });
}

describe('policy simulator conformance', () => {
  it.each(fixture.scenarios.map((s) => [s.name, s] as const))('%s', (_name, scenario) => {
    const calls = parseRecordedCalls(JSON.stringify(scenario.calls));
    const report = simulatePolicy(calls, { policy: scenario.policy });
    expectReport(report, scenario.expected, scenario.summary);
  });

  it('audit log replay', () => {
    const { policy, tools, entries, expected, summary } = fixture.auditScenario;
    const calls = parseRecordedCalls(entries.map((e) => JSON.stringify(e)).join('\n'));
    const report = simulatePolicy(calls, { policy, tools });
    expectReport(report, expected, summary);
  });
});
