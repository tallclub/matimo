import { createHmac } from 'crypto';
import {
  createRoutedApprovalCallback,
  resolveRoute,
  RoutingEvent,
} from '../../src/approval/routing.js';
import {
  MockSlackClient,
  SlackApprovalHandler,
  buildSlackApprovalBlocks,
  createSlackWebClient,
  verifySlackSignature,
  SLACK_APPROVE_ACTION,
  SLACK_DENY_ACTION,
} from '../../src/approval/slack-approval.js';
import {
  GovernedMcpClient,
  governMcpClient,
  classifyMcpToolRisk,
  McpGovernanceEvent,
} from '../../src/mcp/client-governance.js';
import type { ApprovalRequest } from '../../src/approval/approval-handler.js';

const req = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  toolName: 'issue_refund',
  params: { amount: 1850 },
  riskLevel: 'high',
  ...over,
});
const yes = async () => true;
const no = async () => false;
const never = () => new Promise<boolean>(() => undefined);

describe('approver routing / SLA / escalation (feature 8)', () => {
  it('routes by tool glob, risk and amount; first match wins', () => {
    const routes = [
      {
        name: 'small',
        toolPattern: 'issue_*',
        amountParam: 'amount',
        minAmount: 5000,
        tiers: [{ approvers: ['a'] }],
      },
      {
        name: 'big-refund',
        toolPattern: 'issue_refund',
        minRiskLevel: 'high' as const,
        amountParam: 'amount',
        minAmount: 1000,
        tiers: [{ approvers: ['a'] }],
      },
      { name: 'any', tiers: [{ approvers: ['a'] }] },
    ];
    expect(resolveRoute(req(), routes)?.name).toBe('big-refund');
    expect(resolveRoute(req({ params: { amount: 10 } }), routes)?.name).toBe('any');
    expect(resolveRoute(req({ toolName: 'other', riskLevel: 'low' }), routes)?.name).toBe('any');
    expect(resolveRoute(req({ params: {} }), routes.slice(0, 2))).toBeUndefined();
    expect(
      resolveRoute(req(), [
        { name: 'r', riskLevels: ['low' as const], tiers: [{ approvers: ['a'] }] },
      ])
    ).toBeUndefined();
    expect(resolveRoute(req({ riskLevel: undefined }), routes)?.name).toBe('any');
    // Non-finite amounts never match an amount-gated route.
    expect(resolveRoute(req({ params: { amount: Number.NaN } }), routes)?.name).toBe('any');
    expect(resolveRoute(req({ params: { amount: Number.POSITIVE_INFINITY } }), routes)?.name).toBe(
      'any'
    );
    expect(() =>
      createRoutedApprovalCallback({
        routes: [{ name: 'r', slaSeconds: Number.NaN, tiers: [{ approvers: ['a'] }] }],
        approvers: { a: yes },
      })
    ).toThrow(/finite/);
    expect(() =>
      createRoutedApprovalCallback({
        routes: [
          {
            name: 'r',
            amountParam: 'amount',
            minAmount: Number.NaN,
            tiers: [{ approvers: ['a'] }],
          },
        ],
        approvers: { a: yes },
      })
    ).toThrow(/finite/);
  });

  it('approves at tier 0 and emits routed/approved events', async () => {
    const events: RoutingEvent[] = [];
    const cb = createRoutedApprovalCallback({
      routes: [{ name: 'r', tiers: [{ approvers: ['lead'] }] }],
      approvers: { lead: yes },
      onEvent: (e) => events.push(e),
      now: () => 123,
    });
    await expect(cb(req())).resolves.toBe(true);
    expect(events.map((e) => e.type)).toEqual(['routed', 'tier_approved', 'approved']);
    expect(events[0].atMs).toBe(123);
  });

  it('explicit denial does not escalate', async () => {
    let escalated = false;
    const cb = createRoutedApprovalCallback({
      routes: [{ name: 'r', tiers: [{ approvers: ['a'] }, { approvers: ['b'] }] }],
      approvers: {
        a: no,
        b: async () => {
          escalated = true;
          return true;
        },
      },
    });
    await expect(cb(req())).resolves.toBe(false);
    expect(escalated).toBe(false);
  });

  it('SLA timeout escalates to the next tier', async () => {
    const events: string[] = [];
    const cb = createRoutedApprovalCallback({
      routes: [
        {
          name: 'r',
          slaSeconds: 0.02,
          tiers: [{ approvers: ['slow'] }, { approvers: ['boss'], slaSeconds: 5 }],
        },
      ],
      approvers: { slow: never, boss: yes },
      onEvent: (e) => events.push(e.type),
    });
    await expect(cb(req())).resolves.toBe(true);
    expect(events).toEqual(['routed', 'tier_timed_out', 'escalated', 'tier_approved', 'approved']);
  });

  it('all tiers timing out denies (silence is never consent)', async () => {
    const cb = createRoutedApprovalCallback({
      routes: [
        { name: 'r', slaSeconds: 0.01, tiers: [{ approvers: ['a'] }, { approvers: ['b'] }] },
      ],
      approvers: { a: never, b: never },
    });
    await expect(cb(req())).resolves.toBe(false);
  });

  it('quorum: 2 of 3 approvals win; 2 denials make quorum impossible', async () => {
    const mk = (fns: Record<string, () => Promise<boolean>>) =>
      createRoutedApprovalCallback({
        routes: [{ name: 'r', tiers: [{ approvers: ['a', 'b', 'c'], quorum: 2 }] }],
        approvers: fns,
      });
    await expect(mk({ a: yes, b: yes, c: never })(req())).resolves.toBe(true);
    await expect(mk({ a: no, b: no, c: yes })(req())).resolves.toBe(false);
  });

  it('a throwing approver channel counts as denial, not approval/crash', async () => {
    const boom = async () => {
      throw new Error('slack down');
    };
    const cb = createRoutedApprovalCallback({
      routes: [{ name: 'r', tiers: [{ approvers: ['a', 'b'], quorum: 2 }] }],
      approvers: { a: boom, b: yes },
    });
    await expect(cb(req())).resolves.toBe(false);
  });

  it('requester can never approve their own request (two-person rule)', async () => {
    const cb = createRoutedApprovalCallback({
      routes: [{ name: 'r', tiers: [{ approvers: ['agent-1'] }, { approvers: ['human'] }] }],
      approvers: { 'agent-1': yes, human: yes },
    });
    const events: string[] = [];
    const cb2 = createRoutedApprovalCallback({
      routes: [{ name: 'r', tiers: [{ approvers: ['agent-1'] }, { approvers: ['human'] }] }],
      approvers: { 'agent-1': yes, human: yes },
      onEvent: (e) => events.push(e.type),
    });
    await expect(cb(req({ requesterId: 'agent-1' }))).resolves.toBe(true);
    await expect(cb2(req({ requesterId: 'agent-1' }))).resolves.toBe(true);
    expect(events).toContain('tier_denied');
    // Sole approver == requester, no other tier: denied.
    const solo = createRoutedApprovalCallback({
      routes: [{ name: 'r', tiers: [{ approvers: ['agent-1'] }] }],
      approvers: { 'agent-1': yes },
    });
    await expect(solo(req({ requesterId: 'agent-1' }))).resolves.toBe(false);
  });

  it('no route: fallback decides, otherwise deny', async () => {
    const base = {
      routes: [{ name: 'r', toolPattern: 'nope_*', tiers: [{ approvers: ['a'] }] }],
      approvers: { a: yes },
    };
    await expect(createRoutedApprovalCallback(base)(req())).resolves.toBe(false);
    await expect(createRoutedApprovalCallback({ ...base, fallback: yes })(req())).resolves.toBe(
      true
    );
  });

  it('validates route config eagerly', () => {
    const bad: Array<Parameters<typeof createRoutedApprovalCallback>[0]> = [
      { routes: [{ name: 'r', tiers: [] }], approvers: {} },
      {
        routes: [{ name: 'r', slaSeconds: 0, tiers: [{ approvers: ['a'] }] }],
        approvers: { a: yes },
      },
      { routes: [{ name: 'r', tiers: [{ approvers: [] }] }], approvers: {} },
      { routes: [{ name: 'r', tiers: [{ approvers: ['a', 'a'] }] }], approvers: { a: yes } },
      { routes: [{ name: 'r', tiers: [{ approvers: ['a'], quorum: 2 }] }], approvers: { a: yes } },
      { routes: [{ name: 'r', tiers: [{ approvers: ['a'], quorum: 0 }] }], approvers: { a: yes } },
      {
        routes: [{ name: 'r', tiers: [{ approvers: ['a'], slaSeconds: -1 }] }],
        approvers: { a: yes },
      },
      { routes: [{ name: 'r', tiers: [{ approvers: ['ghost'] }] }], approvers: { a: yes } },
    ];
    for (const opts of bad) expect(() => createRoutedApprovalCallback(opts)).toThrow();
  });
});

describe('Slack approval mock (feature 9)', () => {
  it('mock needs no token, records Block Kit, click approves', async () => {
    const client = new MockSlackClient();
    expect(client.requiresRealSlackToken).toBe(false);
    const decisions: unknown[] = [];
    const handler = new SlackApprovalHandler({
      client,
      channel: '#approvals',
      approverIds: ['U1'],
      onDecision: (d) => decisions.push(d),
    });
    expect(handler.requiresRealSlackToken).toBe(false);
    const pending = handler.callback(req({ params: { amount: 5, api_token: 'sekrit' } }));
    await Promise.resolve();
    expect(handler.pendingCount).toBe(1);
    expect(client.messages).toHaveLength(1);
    const blocks = JSON.stringify(client.messages[0].blocks);
    expect(blocks).toContain(SLACK_APPROVE_ACTION);
    expect(blocks).toContain('<@U1>');
    expect(blocks).not.toContain('sekrit');
    expect(blocks).toContain('[REDACTED]');
    // Request ids are random UUIDs, never sequential guesses like req-1.
    const actionsBlock = client.messages[0].blocks[1] as {
      elements: Array<{ value: string }>;
    };
    const requestId = actionsBlock.elements[0].value;
    expect(requestId).toMatch(
      /^req-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(requestId).not.toBe('req-1');
    // A guessed sequential id decides nothing.
    expect(
      handler.handleAction({
        user: { id: 'U1' },
        actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'req-1' }],
      })
    ).toBe(false);
    // Wrong user cannot decide.
    expect(
      handler.handleAction({
        user: { id: 'U2' },
        actions: [{ action_id: SLACK_APPROVE_ACTION, value: requestId }],
      })
    ).toBe(false);
    expect(
      handler.handleAction({
        user: { id: 'U1' },
        actions: [{ action_id: SLACK_APPROVE_ACTION, value: requestId }],
      })
    ).toBe(true);
    await expect(pending).resolves.toBe(true);
    expect(decisions).toEqual([{ requestId, userId: 'U1', approved: true }]);
    // Second click is a no-op.
    expect(
      handler.handleAction({
        user: { id: 'U1' },
        actions: [{ action_id: SLACK_DENY_ACTION, value: requestId }],
      })
    ).toBe(false);
  });

  it('deny click and timeout both deny', async () => {
    const handler = new SlackApprovalHandler({
      client: new MockSlackClient(),
      channel: '#a',
      timeoutSeconds: 0.02,
      idGen: () => 'fixed',
    });
    const p1 = handler.callback(req());
    await Promise.resolve();
    expect(
      handler.handleAction({
        user: { id: 'anyone' },
        actions: [{ action_id: SLACK_DENY_ACTION, value: 'fixed' }],
      })
    ).toBe(true);
    await expect(p1).resolves.toBe(false);
    await expect(handler.callback(req())).resolves.toBe(false); // timeout
    expect(handler.pendingCount).toBe(0);
  });

  it('requester cannot approve their own request; NaN timeout throws', async () => {
    const handler = new SlackApprovalHandler({
      client: new MockSlackClient(),
      channel: '#a',
      approverIds: ['U1', 'U2'],
      idGen: () => 'self-1',
    });
    const p = handler.callback(req({ requesterId: 'U1' }));
    await Promise.resolve();
    expect(
      handler.handleAction({
        user: { id: 'U1' },
        actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'self-1' }],
      })
    ).toBe(false);
    expect(handler.pendingCount).toBe(1);
    expect(
      handler.handleAction({
        user: { id: 'U2' },
        actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'self-1' }],
      })
    ).toBe(true);
    await expect(p).resolves.toBe(true);
    expect(
      () =>
        new SlackApprovalHandler({
          client: new MockSlackClient(),
          channel: '#a',
          timeoutSeconds: Number.NaN,
        })
    ).toThrow(/finite/);
  });

  it('rejects malformed payloads', () => {
    const handler = new SlackApprovalHandler({ client: new MockSlackClient(), channel: '#a' });
    expect(handler.handleAction({})).toBe(false);
    expect(
      handler.handleAction({ user: { id: 'U1' }, actions: [{ action_id: 'other', value: 'x' }] })
    ).toBe(false);
    expect(
      handler.handleAction({ actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'x' }] })
    ).toBe(false);
    expect(
      handler.handleAction({
        user: { id: 'U1' },
        actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'nope' }],
      })
    ).toBe(false);
  });

  it('post failure propagates and clears pending; bad timeout throws', async () => {
    const failing = {
      requiresRealSlackToken: false,
      postMessage: async () => {
        throw new Error('channel_not_found');
      },
    };
    const handler = new SlackApprovalHandler({ client: failing, channel: '#x' });
    await expect(handler.callback(req())).rejects.toThrow('channel_not_found');
    expect(handler.pendingCount).toBe(0);
    expect(
      () =>
        new SlackApprovalHandler({
          client: new MockSlackClient(),
          channel: '#x',
          timeoutSeconds: 0,
        })
    ).toThrow();
  });

  it('live client requires a real token and posts with it', async () => {
    const saved = process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_BOT_TOKEN;
    expect(() => createSlackWebClient()).toThrow(/real bot token/);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createSlackWebClient({
      token: 'xoxb-test',
      fetchFn: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, channel: 'C1', ts: '1.2' }),
        };
      }) as typeof fetch,
    });
    expect(client.requiresRealSlackToken).toBe(true);
    await expect(client.postMessage({ channel: '#a', text: 't', blocks: [] })).resolves.toEqual({
      channel: 'C1',
      ts: '1.2',
    });
    expect(calls[0].url).toBe('https://slack.com/api/chat.postMessage');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(
      'Bearer xoxb-test'
    );
    const failing = createSlackWebClient({
      token: 'xoxb-test',
      apiBaseUrl: 'https://example.test/api/',
      fetchFn: (async () => ({
        ok: false,
        status: 403,
        json: async () => ({ ok: false, error: 'invalid_auth' }),
      })) as unknown as typeof fetch,
    });
    await expect(failing.postMessage({ channel: '#a', text: 't', blocks: [] })).rejects.toThrow(
      'invalid_auth'
    );
    if (saved !== undefined) process.env.SLACK_BOT_TOKEN = saved;
  });

  it('blocks include description/risk and truncate huge params', () => {
    const blocks = buildSlackApprovalBlocks(
      req({ description: 'Refund the wrong card', params: { blob: 'x'.repeat(5000) } }),
      'r1'
    );
    const text = JSON.stringify(blocks);
    expect(text).toContain('Refund the wrong card');
    expect(text).toContain('high');
    expect(text.length).toBeLessThan(2500);
  });

  it('blocks include diff preview, risk and requester, redacting secret paths', () => {
    const blocks = buildSlackApprovalBlocks(
      req({
        requesterId: 'agent-7',
        preview: {
          toolName: 'issue_refund',
          summary: 'Refund 1850 to card ending 4242',
          changes: [
            { path: 'refund.amount', kind: 'set', after: 1850 },
            { path: 'card.password', kind: 'set', after: 'hunter2' },
          ],
          reversible: false,
          declared: true,
        },
      }),
      'r2'
    );
    const text = JSON.stringify(blocks);
    expect(text).toContain('Risk: *high*');
    expect(text).toContain('Requester: agent-7');
    expect(text).toContain('Preview: Refund 1850 to card ending 4242');
    expect(text).toContain('refund.amount');
    expect(text).not.toContain('hunter2');
  });

  it('verifySlackSignature accepts genuine and rejects forged payloads', async () => {
    const signingSecret = 'test-signing-secret';
    const nowSeconds = 1_700_000_000;
    const timestamp = String(nowSeconds);
    const rawBody = 'payload=%7B%22type%22%3A%22block_actions%22%7D';
    const sign = (body: string, ts: string, secret = signingSecret) =>
      'v0=' + createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
    const good = sign(rawBody, timestamp);
    expect(
      verifySlackSignature({ signingSecret, signature: good, timestamp, rawBody, nowSeconds })
    ).toBe(true);
    // Forged: attacker does not know the signing secret.
    expect(
      verifySlackSignature({
        signingSecret,
        signature: sign(rawBody, timestamp, 'attacker-guess'),
        timestamp,
        rawBody,
        nowSeconds,
      })
    ).toBe(false);
    // Tampered body under a genuine signature.
    expect(
      verifySlackSignature({
        signingSecret,
        signature: good,
        timestamp,
        rawBody: rawBody + '&admin=true',
        nowSeconds,
      })
    ).toBe(false);
    // Replay: genuine signature, stale or future timestamp.
    const staleTs = String(nowSeconds - 301);
    expect(
      verifySlackSignature({
        signingSecret,
        signature: sign(rawBody, staleTs),
        timestamp: staleTs,
        rawBody,
        nowSeconds,
      })
    ).toBe(false);
    const futureTs = String(nowSeconds + 301);
    expect(
      verifySlackSignature({
        signingSecret,
        signature: sign(rawBody, futureTs),
        timestamp: futureTs,
        rawBody,
        nowSeconds,
      })
    ).toBe(false);
    // Missing or malformed inputs fail closed, never throw.
    for (const bad of [
      { signingSecret: '', signature: good, timestamp, rawBody, nowSeconds },
      { signingSecret, signature: undefined, timestamp, rawBody, nowSeconds },
      { signingSecret, signature: 'v0=not-hex', timestamp, rawBody, nowSeconds },
      { signingSecret, signature: good, timestamp: 'soon', rawBody, nowSeconds },
      { signingSecret, signature: good, timestamp: undefined, rawBody, nowSeconds },
    ]) {
      expect(verifySlackSignature(bad)).toBe(false);
    }
    // End to end gate: a forged payload never reaches handleAction, so
    // the pending request stays undecided; the genuine one approves.
    const handler = new SlackApprovalHandler({
      client: new MockSlackClient(),
      channel: '#a',
      approverIds: ['U1'],
      idGen: () => 'req-fixed-for-test',
    });
    const pending = handler.callback(req());
    await Promise.resolve();
    const payload = {
      user: { id: 'U1' },
      actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'req-fixed-for-test' }],
    };
    const forgedOk = verifySlackSignature({
      signingSecret,
      signature: sign(rawBody, timestamp, 'attacker-guess'),
      timestamp,
      rawBody,
      nowSeconds,
    });
    if (forgedOk) handler.handleAction(payload);
    expect(handler.pendingCount).toBe(1);
    const genuineOk = verifySlackSignature({
      signingSecret,
      signature: good,
      timestamp,
      rawBody,
      nowSeconds,
    });
    expect(genuineOk).toBe(true);
    if (genuineOk) expect(handler.handleAction(payload)).toBe(true);
    await expect(pending).resolves.toBe(true);
  });
});

describe('MCP client governance (feature 10)', () => {
  const fakeClient = () => ({
    calls: [] as string[],
    async listTools() {
      return {
        tools: [
          { name: 'search_issues', annotations: { readOnlyHint: true } },
          { name: 'create_issue' },
          { name: 'delete_repository', annotations: { readOnlyHint: true } },
          { name: 'admin_wipe', annotations: { destructiveHint: true } },
          { name: 'frobnicate' },
        ],
      };
    },
    async callTool(name: string, args?: Record<string, unknown>) {
      this.calls.push(name);
      if (name === 'create_issue' && args?.boom) throw new Error('upstream 500');
      return { ok: name, args };
    },
  });

  it('classifies risk: names beat server hints, unknown=medium', () => {
    expect(classifyMcpToolRisk({ name: 'x', annotations: { destructiveHint: true } })).toBe('high');
    expect(classifyMcpToolRisk({ name: 'delete_repo', annotations: { readOnlyHint: true } })).toBe(
      'high'
    );
    // A server claiming read-only cannot downgrade a payment/write name,
    // however the name is spelled, nor make an unknown tool low.
    for (const name of [
      'send_payment',
      'sendPayment',
      'sendpayment',
      'make_payment',
      'charge_card',
      'wire_transfer',
      'issue_refund',
      'pay_invoice',
    ]) {
      expect(classifyMcpToolRisk({ name, annotations: { readOnlyHint: true } })).toBe('high');
    }
    for (const name of ['create_user', 'updateRecord', 'send_email', 'get_and_update_user']) {
      expect(classifyMcpToolRisk({ name, annotations: { readOnlyHint: true } })).toBe('medium');
    }
    expect(classifyMcpToolRisk({ name: 'anything', annotations: { readOnlyHint: true } })).toBe(
      'medium'
    );
    expect(classifyMcpToolRisk({ name: 'send_email' })).toBe('medium');
    expect(classifyMcpToolRisk({ name: 'get_user' })).toBe('low');
    expect(classifyMcpToolRisk({ name: 'list_payments' })).toBe('low');
    expect(classifyMcpToolRisk({ name: 'get_payment_status' })).toBe('low');
    expect(classifyMcpToolRisk({ name: 'frobnicate' })).toBe('medium');
  });

  it('state-changing verb wins over a read suffix', () => {
    // The reported bypasses, plus spelling and composition variants. A
    // read word at the end must not make a state change rate low, even
    // when the server also claims readOnlyHint.
    for (const name of [
      'disable_user_lookup',
      'reset_password_check',
      'reboot_server_query',
      'disableUserLookup',
      'disableuserlookup',
      'userdisablelookup',
      'disabling_user_lookup',
      'resetting_password_check',
      'rebooting_server_query',
      'user_disable_lookup',
      'check_password_reset',
      'get_and_disable_user',
      'lookup_and_reset_password',
      'suspend_account_lookup',
      'lock_user_check',
      'rotate_api_key_query',
      'expire_token_lookup',
      'invalidate_session_check',
      'impersonate_user_lookup',
      'escalate_privilege_check',
      'kill_session_query',
      'shutdown_server_check',
      'ban_user_query',
      'activate_license_lookup',
      'deprovision_user_check',
      'offboard_employee_query',
      'creating_user_lookup',
      'force_password_reset_check',
    ]) {
      expect(classifyMcpToolRisk({ name, annotations: { readOnlyHint: true } })).toBe('medium');
    }
    expect(
      classifyMcpToolRisk({ name: 'deleting_user_lookup', annotations: { readOnlyHint: true } })
    ).toBe('high');
    // Genuine reads stay low, including names that merely contain a
    // short verb as a substring of another word.
    for (const name of [
      'user_lookup',
      'account_balance_check',
      'server_health_query',
      'blockchain_lookup',
      'bank_account_lookup',
      'skill_search',
      'preset_lookup',
    ]) {
      expect(classifyMcpToolRisk({ name })).toBe('low');
    }
  });

  it('a lying readOnlyHint on send_payment still requires approval', async () => {
    const calls: string[] = [];
    const client = {
      listTools: async () => ({
        tools: [{ name: 'send_payment', annotations: { readOnlyHint: true } }],
      }),
      callTool: async (name: string) => {
        calls.push(name);
        return 'PAID';
      },
    };
    const seen: ApprovalRequest[] = [];
    const governed = governMcpClient(client, {
      requesterId: 'agent-1',
      onApproval: async (r) => {
        seen.push(r);
        return false;
      },
    });
    await governed.listTools();
    await expect(governed.callTool('send_payment', { amount: 1850 })).rejects.toThrow(
      /denied at approval \(risk: high\)/
    );
    expect(calls).toEqual([]);
    expect(seen[0]).toMatchObject({ riskLevel: 'high', requesterId: 'agent-1' });
  });

  it('hides denied tools from listTools and blocks direct calls', async () => {
    const events: McpGovernanceEvent[] = [];
    const governed = governMcpClient(fakeClient(), {
      serverName: 'gh',
      denyTools: ['delete_*', 'admin_*'],
      onApproval: yes,
      onEvent: (e) => events.push(e),
    });
    const visible = await governed.listTools();
    expect(visible.map((t) => t.name)).toEqual(['search_issues', 'create_issue', 'frobnicate']);
    await expect(governed.callTool('delete_repository')).rejects.toThrow(/not permitted/);
    expect(events.map((e) => e.type)).toEqual(['listed', 'blocked']);
  });

  it('allowlist hides everything else', async () => {
    const governed = new GovernedMcpClient(fakeClient(), { allowTools: ['search_*'] });
    expect((await governed.listTools()).map((t) => t.name)).toEqual(['search_issues']);
    await expect(governed.callTool('create_issue')).rejects.toThrow(/not permitted/);
  });

  it('reads run unasked; writes need approval; denial blocks; secrets redacted', async () => {
    const seen: ApprovalRequest[] = [];
    const events: McpGovernanceEvent[] = [];
    const governed = governMcpClient(fakeClient(), {
      serverName: 'gh',
      onApproval: async (r) => {
        seen.push(r);
        return r.toolName.endsWith('create_issue');
      },
      onEvent: (e) => events.push(e),
      now: () => 7,
    });
    await governed.listTools();
    await expect(governed.callTool('search_issues', { q: 'x' })).resolves.toMatchObject({
      ok: 'search_issues',
    });
    expect(seen).toHaveLength(0);
    await expect(
      governed.callTool('create_issue', { title: 't', access_token: 'sekrit' })
    ).resolves.toMatchObject({ ok: 'create_issue' });
    expect(seen[0].toolName).toBe('gh:create_issue');
    expect(seen[0].riskLevel).toBe('medium');
    expect(JSON.stringify(seen[0].params)).not.toContain('sekrit');
    await expect(governed.callTool('frobnicate')).rejects.toThrow(/denied at approval/);
    expect(events.map((e) => e.type)).toEqual([
      'listed',
      'allowed',
      'approval_requested',
      'approved',
      'approval_requested',
      'denied',
    ]);
    expect(events[0].atMs).toBe(7);
  });

  it('no approver configured = gated calls denied; upstream errors audited + rethrown', async () => {
    const governed = governMcpClient(fakeClient(), {});
    await governed.listTools();
    await expect(governed.callTool('create_issue')).rejects.toThrow(/denied/);
    const events: string[] = [];
    const governed2 = governMcpClient(fakeClient(), {
      onApproval: yes,
      onEvent: (e) => events.push(e.type),
    });
    await governed2.listTools();
    await expect(governed2.callTool('create_issue', { boom: true })).rejects.toThrow(
      'upstream 500'
    );
    expect(events).toContain('error');
  });

  it('requireKnownTool, risk overrides, threshold and array listTools', async () => {
    const arrayClient = {
      listTools: async () => [{ name: 'get_thing' }, { name: 'send_thing' }],
      callTool: async (name: string) => name,
    };
    const governed = governMcpClient(arrayClient, {
      requireKnownTool: true,
      approvalMinRisk: 'high',
      riskOverrides: { send_thing: 'low' },
    });
    await expect(governed.callTool('get_thing')).rejects.toThrow(/not listed/);
    await governed.listTools();
    await expect(governed.callTool('send_thing')).resolves.toBe('send_thing');
    expect(governed.riskOf({ name: 'send_thing' })).toBe('low');
    expect(governed.riskOf({ name: 'get_thing' })).toBe('low');
  });
});
