import {
  DefaultPolicyEngine,
  formatSimulationReport,
  parseRecordedCalls,
  parseToolDefinitions,
  serializeSimulationReport,
  simulatePolicy,
  type RecordedCall,
  type ToolDefinition,
} from '../../../src/index';

const getPost: ToolDefinition = {
  name: 'get_post',
  version: '1.0.0',
  description: 'read',
  execution: { type: 'http', method: 'GET', url: 'https://api.example.com/posts/1' },
};
const refund: ToolDefinition = {
  name: 'create_refund',
  version: '1.0.0',
  description: 'refund',
  requires_approval: true,
  risk: 'high',
  execution: { type: 'http', method: 'POST', url: 'https://api.example.com/refunds' },
};

describe('simulatePolicy', () => {
  it('allows a read and reports no diff without a recorded decision', () => {
    const report = simulatePolicy([{ tool: getPost }]);
    expect(report.results).toEqual([
      {
        index: 0,
        toolName: 'get_post',
        outcome: 'would_allow',
        gate: 'none',
        reason: 'Allowed by the candidate policy; no approval required',
        riskLevel: 'low',
        recordedDecision: null,
        changed: null,
      },
    ]);
    expect(report.summary).toEqual({
      total: 1,
      wouldAllow: 1,
      wouldRequireApproval: 0,
      wouldBlock: 0,
      changed: 0,
      unchanged: 0,
      withoutRecordedDecision: 1,
    });
  });

  it('never executes the tool and ignores pre-approval env vars', () => {
    const previous = process.env.MATIMO_AUTO_APPROVE;
    process.env.MATIMO_AUTO_APPROVE = 'true';
    try {
      const dangerous: ToolDefinition = {
        name: 'boom',
        version: '1.0.0',
        description: 'would throw if run',
        requires_approval: true,
        execution: { type: 'function', code: 'throw new Error("executed")' },
      };
      const report = simulatePolicy([{ tool: dangerous, recordedDecision: 'would_allow' }]);
      expect(report.results[0].outcome).toBe('would_require_approval');
      expect(report.results[0].changed).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.MATIMO_AUTO_APPROVE;
      else process.env.MATIMO_AUTO_APPROVE = previous;
    }
  });

  it('resolves tools by name from an array and from a map', () => {
    const calls: RecordedCall[] = [{ toolName: 'create_refund' }, { toolName: 'get_post' }];
    for (const tools of [[getPost, refund], { get_post: getPost, create_refund: refund }]) {
      const report = simulatePolicy(calls, { tools });
      expect(report.results.map((r) => r.outcome)).toEqual([
        'would_require_approval',
        'would_allow',
      ]);
    }
  });

  it('rejects duplicate tool definitions', () => {
    expect(() => simulatePolicy([], { tools: [getPost, getPost] })).toThrow(
      'Duplicate tool definition for "get_post"'
    );
  });

  it('blocks unknown tools with a null risk level', () => {
    const report = simulatePolicy([{ toolName: 'ghost' }]);
    expect(report.results[0]).toMatchObject({
      outcome: 'would_block',
      gate: 'unknown_tool',
      riskLevel: null,
      reason: 'Tool "ghost" not found in the supplied tool definitions',
    });
  });

  it('uses a custom engine and its governance mode', () => {
    const engine = new DefaultPolicyEngine({ governanceMode: 'legacy' });
    const deleteUser: ToolDefinition = {
      name: 'delete_user',
      version: '1.0.0',
      description: 'delete',
      execution: { type: 'http', method: 'DELETE', url: 'https://api.example.com/users/1' },
    };
    expect(simulatePolicy([{ tool: deleteUser }], { engine }).results[0].outcome).toBe(
      'would_allow'
    );
    // An explicit governanceMode option wins over the engine's.
    expect(
      simulatePolicy([{ tool: deleteUser }], { engine, governanceMode: 'secure' }).results[0]
        .outcome
    ).toBe('would_require_approval');
  });

  it('scans command and sql content for destructive keywords', () => {
    const shell: ToolDefinition = {
      name: 'run_report',
      version: '1.0.0',
      description: 'command',
      requires_approval: false,
      execution: { type: 'command', command: 'ls' },
    };
    expect(
      simulatePolicy([{ tool: shell, params: { command: 'rm -rf /; DROP x' } }]).results[0]
    ).toMatchObject({ outcome: 'would_require_approval', gate: 'approval' });
    expect(simulatePolicy([{ tool: shell, params: { command: 'ls' } }]).results[0].outcome).toBe(
      'would_allow'
    );
    // A non-string command param is not scanned, as in execute().
    expect(simulatePolicy([{ tool: shell, params: { command: 42 } }]).results[0].outcome).toBe(
      'would_allow'
    );
  });

  it('only scans all params when scanAllParams is set', () => {
    const call: RecordedCall = { tool: getPost, params: { note: 'please DELETE this' } };
    expect(simulatePolicy([call]).results[0].outcome).toBe('would_allow');
    expect(simulatePolicy([call], { scanAllParams: true }).results[0]).toMatchObject({
      outcome: 'would_require_approval',
      reason: 'Scanned content contains a destructive keyword',
    });
    // No string params at all: nothing to scan.
    expect(
      simulatePolicy([{ tool: getPost, params: { id: 1 } }], { scanAllParams: true }).results[0]
        .outcome
    ).toBe('would_allow');
  });

  it('serializes to the canonical snake_case shape', () => {
    const report = simulatePolicy([
      { tool: getPost, recordedDecision: 'would_allow' },
      { toolName: 'ghost' },
    ]);
    expect(serializeSimulationReport(report)).toEqual({
      results: [
        {
          index: 0,
          tool_name: 'get_post',
          outcome: 'would_allow',
          gate: 'none',
          reason: 'Allowed by the candidate policy; no approval required',
          risk_level: 'low',
          recorded_decision: 'would_allow',
          changed: false,
        },
        {
          index: 1,
          tool_name: 'ghost',
          outcome: 'would_block',
          gate: 'unknown_tool',
          reason: 'Tool "ghost" not found in the supplied tool definitions',
          risk_level: null,
          recorded_decision: null,
          changed: null,
        },
      ],
      summary: {
        total: 2,
        would_allow: 1,
        would_require_approval: 0,
        would_block: 1,
        changed: 0,
        unchanged: 1,
        without_recorded_decision: 1,
      },
    });
  });

  it('formats a human-readable report', () => {
    const report = simulatePolicy([
      { tool: refund, recordedDecision: 'would_allow' },
      { tool: getPost },
    ]);
    expect(formatSimulationReport(report)).toBe(
      [
        'Policy simulation: 2 call(s) — would_allow 1, would_require_approval 1, ' +
          'would_block 0; changed 1, unchanged 0, no recorded decision 1',
        '#1 create_refund: would_require_approval (recorded would_allow, changed, ' +
          'gate approval) — Tool definition requires approval (requires_approval ' +
          'or secure-mode default)',
        '#2 get_post: would_allow (no recorded decision, gate none) — Allowed by ' +
          'the candidate policy; no approval required',
      ].join('\n')
    );
  });
});

describe('parseRecordedCalls', () => {
  it('parses empty input, arrays, {calls}, single objects and JSONL', () => {
    expect(parseRecordedCalls('  ')).toEqual([]);
    expect(parseRecordedCalls('[{"toolName":"a"}]')).toEqual([{ toolName: 'a' }]);
    expect(parseRecordedCalls('{"calls":[{"tool_name":"a"}]}')).toEqual([{ toolName: 'a' }]);
    expect(parseRecordedCalls('{"toolName":"a"}')).toEqual([{ toolName: 'a' }]);
    expect(parseRecordedCalls('{"toolName":"a"}\n\n{"toolName":"b"}\n')).toEqual([
      { toolName: 'a' },
      { toolName: 'b' },
    ]);
  });

  it('parses params, context, timestamp and recorded-decision aliases', () => {
    const [call] = parseRecordedCalls(
      JSON.stringify([
        {
          tool: getPost,
          toolName: 'get_post',
          params: { id: 1 },
          context: {
            agent_id: 'agent-1',
            environment: 'production',
            roles: ['admin'],
            metadata: { team: 'ops' },
          },
          recorded_decision: 'denied',
          timestamp: '2027-01-01T00:00:00.000Z',
        },
      ])
    );
    expect(call).toMatchObject({
      toolName: 'get_post',
      params: { id: 1 },
      context: {
        agentId: 'agent-1',
        environment: 'production',
        roles: ['admin'],
        metadata: { team: 'ops' },
      },
      recordedDecision: 'would_block',
      timestamp: '2027-01-01T00:00:00.000Z',
    });
    expect(call.tool?.name).toBe('get_post');
    for (const [alias, outcome] of [
      ['allowed', 'would_allow'],
      ['pending_approval', 'would_require_approval'],
      ['approval_required', 'would_require_approval'],
      ['blocked', 'would_block'],
    ] as const) {
      expect(
        parseRecordedCalls(JSON.stringify([{ toolName: 'a', recordedDecision: alias }]))[0]
          .recordedDecision
      ).toBe(outcome);
    }
    expect(
      parseRecordedCalls('[{"toolName":"a","recordedDecision":null}]')[0].recordedDecision
    ).toBeUndefined();
  });

  it('rejects malformed input with the offending entry named', () => {
    expect(() => parseRecordedCalls('42')).toThrow(
      'recorded calls must be a JSON array, object, or JSONL'
    );
    expect(() => parseRecordedCalls('{"toolName":"a"}\nnot json')).toThrow(
      /Invalid JSON on line 2 of recorded calls/
    );
    expect(() => parseRecordedCalls('[42]')).toThrow('Recorded call 1 must be an object');
    expect(() => parseRecordedCalls('[{}]')).toThrow(
      'Recorded call 1 needs a "tool" definition or a "toolName"'
    );
    expect(() =>
      parseRecordedCalls(JSON.stringify([{ tool: getPost, toolName: 'other' }]))
    ).toThrow('tool name "get_post" does not match toolName "other"');
    expect(() => parseRecordedCalls('[{"tool":{"name":"x"}}]')).toThrow(
      /Recorded call 1 tool is not a valid tool definition/
    );
    expect(() => parseRecordedCalls('[{"toolName":"a","params":[1]}]')).toThrow(
      '"params" must be an object'
    );
    expect(() => parseRecordedCalls('[{"toolName":"a","context":"prod"}]')).toThrow(
      '"context" must be an object'
    );
    expect(() => parseRecordedCalls('[{"toolName":"a","context":{"environment":3}}]')).toThrow(
      'context.environment must be a string'
    );
    expect(() => parseRecordedCalls('[{"toolName":"a","context":{"roles":"admin"}}]')).toThrow(
      'context.roles must be an array of strings'
    );
    expect(() => parseRecordedCalls('[{"toolName":"a","context":{"metadata":[1]}}]')).toThrow(
      'context.metadata must be an object'
    );
    expect(() => parseRecordedCalls('[{"toolName":"a","recordedDecision":"maybe"}]')).toThrow(
      'recordedDecision must be would_allow'
    );
  });

  it('converts audit events, carrying markers and environment forward', () => {
    const entries = [
      { type: 'tool:quarantined', toolName: 'create_post', environment: 'production' },
      { type: 'tool:quarantine_approved', toolName: 'create_post' },
      { type: 'tool:executed', toolName: 'create_post', agentId: 'agent-1' },
      { type: 'tool:execution_failed', tool_name: 'get_post' },
      { type: 'tool:approval_granted', toolName: 'create_refund' },
      { type: 'tool:approval_denied', toolName: 'create_refund' },
      { type: 'tool:revoked', toolName: 'create_post' },
      { type: 'tool:executed' },
      { seq: 9, prevHash: 'x', hash: 'y', event: { type: 'skills:reloaded', loaded: 1 } },
    ];
    const calls = parseRecordedCalls(entries.map((e) => JSON.stringify(e)).join('\n'));
    expect(calls).toEqual([
      {
        toolName: 'create_post',
        context: { agentId: 'agent-1', environment: 'production' },
        recordedDecision: 'would_require_approval',
        timestamp: undefined,
      },
      {
        toolName: 'get_post',
        context: {},
        recordedDecision: 'would_allow',
        timestamp: undefined,
      },
      {
        toolName: 'create_refund',
        context: {},
        recordedDecision: 'would_require_approval',
        timestamp: undefined,
      },
    ]);
  });
});

describe('parseToolDefinitions', () => {
  it('parses arrays and name maps, and empty input', () => {
    expect(parseToolDefinitions('')).toEqual([]);
    expect(parseToolDefinitions(JSON.stringify([getPost]))[0].name).toBe('get_post');
    expect(parseToolDefinitions(JSON.stringify({ get_post: getPost }))[0].name).toBe('get_post');
  });

  it('rejects malformed tool definitions', () => {
    expect(() => parseToolDefinitions('not json')).toThrow(/Invalid JSON in tool definitions/);
    expect(() => parseToolDefinitions('42')).toThrow(
      'Tool definitions must be a JSON array or an object mapping name to definition'
    );
    expect(() => parseToolDefinitions('[{"name":"x"}]')).toThrow(
      /Tool definition 1 is not a valid tool definition/
    );
    expect(() => parseToolDefinitions(JSON.stringify([getPost, getPost]))).toThrow(
      'Duplicate tool definition for "get_post"'
    );
  });
});
