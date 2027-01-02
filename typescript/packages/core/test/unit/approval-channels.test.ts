import fs from 'fs';
import path from 'path';
import {
  EmailApprovalChannel,
  MobilePushApprovalChannel,
  MultiChannelApprovalChannel,
  TeamsApprovalChannel,
  TelegramApprovalChannel,
  createApprovalCallback,
  parseApprovalDecision,
  redactParams,
  type ApprovalChannelRequest,
} from '../../src/approval/channels';

/**
 * Approval channels, mirrors python test_approval_channels.py.
 * Mock-verified only: senders are fakes. Live delivery needs real provider
 * credentials (mail, Teams webhook, Telegram bot, push service).
 */

const fixture = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../conformance/approval/channels.json'),
    'utf8'
  )
) as {
  decision_cases: Array<{ name: string; response: unknown; expected: boolean | null }>;
  redact_cases: Array<{
    name: string;
    params: Record<string, unknown>;
    expected: Record<string, unknown>;
  }>;
};

const REQUEST: ApprovalChannelRequest = {
  toolName: 'stripe_create_refund',
  description: 'Refund a customer',
  params: { amount: 750, api_key: 'sk-live-secret' },
  requestId: 'req-1',
  approveUrl: 'https://example.com/approve/req-1',
  denyUrl: 'https://example.com/deny/req-1',
};

class FakeSender {
  payloads: Array<Record<string, unknown>> = [];
  constructor(
    private response: unknown = null,
    private error?: Error
  ) {}
  send = async (payload: Record<string, unknown>): Promise<unknown> => {
    this.payloads.push(payload);
    if (this.error) throw this.error;
    return this.response;
  };
}

describe('approval channels conformance', () => {
  it.each(fixture.decision_cases.map((c) => [c.name, c] as const))(
    'decision: %s',
    (_name, testCase) => {
      expect(parseApprovalDecision(testCase.response)).toBe(testCase.expected);
    }
  );
  it.each(fixture.redact_cases.map((c) => [c.name, c] as const))(
    'redact: %s',
    (_name, testCase) => {
      expect(redactParams(testCase.params)).toEqual(testCase.expected);
    }
  );
});

describe('approval channels', () => {
  it('email payload and approval', async () => {
    const sender = new FakeSender({ decision: 'approved' });
    const channel = new EmailApprovalChannel({
      to: 'ops@example.com',
      sender: sender.send,
      fromAddress: 'matimo@example.com',
    });
    await expect(channel.requestApproval(REQUEST)).resolves.toBe(true);
    const payload = sender.payloads[0];
    expect(payload.channel).toBe('email');
    expect(payload.to).toBe('ops@example.com');
    expect(payload.from).toBe('matimo@example.com');
    expect(payload.subject).toBe('[Matimo approval] stripe_create_refund');
    expect(payload.body).not.toContain('sk-live-secret');
    expect(payload.body).toContain('[REDACTED]');
    expect(payload.body).toContain('Approve: https://example.com/approve/req-1');
    expect(channel.lastError).toBeNull();
  });

  it('teams payload card actions', async () => {
    const sender = new FakeSender(true);
    const channel = new TeamsApprovalChannel({
      webhookUrl: 'https://outlook.office.com/webhook/abc',
      sender: sender.send,
    });
    await expect(channel.requestApproval(REQUEST)).resolves.toBe(true);
    const card = sender.payloads[0].card as {
      type: string;
      actions: Array<{ title: string }>;
    };
    expect(card.type).toBe('AdaptiveCard');
    expect(card.actions.map((a) => a.title)).toEqual(['Approve', 'Deny']);
  });

  it('telegram payload carries no token', async () => {
    const sender = new FakeSender({ approved: true });
    const channel = new TelegramApprovalChannel({
      chatId: '12345',
      sender: sender.send,
      botToken: '123:secret-token',
    });
    await expect(channel.requestApproval(REQUEST)).resolves.toBe(true);
    const payload = sender.payloads[0];
    expect(payload.chat_id).toBe('12345');
    expect(JSON.stringify(payload)).not.toContain('secret-token');
    expect(String(channel)).not.toContain('secret-token');
    const markup = payload.reply_markup as {
      inline_keyboard: Array<Array<{ text: string }>>;
    };
    expect(markup.inline_keyboard[0].map((b) => b.text)).toEqual(['Approve', 'Deny']);
  });

  it('mobile push payload', async () => {
    const sender = new FakeSender({ status: 'yes' });
    const channel = new MobilePushApprovalChannel({
      deviceTokens: ['tok-1', ' '],
      sender: sender.send,
    });
    await expect(channel.requestApproval(REQUEST)).resolves.toBe(true);
    const payload = sender.payloads[0];
    expect(payload.device_tokens).toEqual(['tok-1']);
    const data = payload.data as {
      params: Record<string, unknown>;
      approve_url: string;
    };
    expect(data.params.api_key).toBe('[REDACTED]');
    expect(data.approve_url).toBe('https://example.com/approve/req-1');
  });

  it('no urls means no buttons; request id is generated', async () => {
    const sender = new FakeSender(false);
    const channel = new TelegramApprovalChannel({ chatId: '1', sender: sender.send });
    await expect(channel.requestApproval({ toolName: 'x_tool' })).resolves.toBe(false);
    const payload = sender.payloads[0];
    expect((payload.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard).toEqual([]);
    expect(payload.request_id).toBeTruthy();
  });

  it('fails closed on sender error and unknown response', async () => {
    const channel = new EmailApprovalChannel({
      to: 'ops@example.com',
      sender: new FakeSender(null, new Error('smtp down')).send,
    });
    await expect(channel.requestApproval(REQUEST)).resolves.toBe(false);
    expect(channel.lastError).toBe('smtp down');

    const channel2 = new EmailApprovalChannel({
      to: 'ops@example.com',
      sender: new FakeSender({ ok: true }).send,
    });
    await expect(channel2.requestApproval(REQUEST)).resolves.toBe(false);
    expect(channel2.lastError).toContain('No recognisable');

    const channel3 = new EmailApprovalChannel({
      to: 'ops@example.com',
      sender: async () => {
        throw 'string failure';
      },
    });
    await expect(channel3.requestApproval(REQUEST)).resolves.toBe(false);
    expect(channel3.lastError).toBe('string failure');
  });

  it('multi any/all', async () => {
    const deny = new EmailApprovalChannel({
      to: 'a@example.com',
      sender: new FakeSender(false).send,
    });
    const approve = new TelegramApprovalChannel({
      chatId: '1',
      sender: new FakeSender(true).send,
    });
    await expect(
      new MultiChannelApprovalChannel([deny, approve], 'any').requestApproval(REQUEST)
    ).resolves.toBe(true);
    await expect(
      new MultiChannelApprovalChannel([approve, deny], 'all').requestApproval(REQUEST)
    ).resolves.toBe(false);
    await expect(
      new MultiChannelApprovalChannel([approve], 'all').requestApproval(REQUEST)
    ).resolves.toBe(true);
    await expect(
      new MultiChannelApprovalChannel([deny], 'any').requestApproval(REQUEST)
    ).resolves.toBe(false);
  });

  it('callback adapter', async () => {
    const sender = new FakeSender(true);
    const channel = new EmailApprovalChannel({
      to: 'ops@example.com',
      sender: sender.send,
    });
    const callback = createApprovalCallback(channel);
    await expect(
      callback({ toolName: 'delete_user', description: 'd', params: { id: 1 } })
    ).resolves.toBe(true);
    expect(sender.payloads[0].tool_name).toBe('delete_user');
  });

  it('bare request on all channels (defaults, no urls)', async () => {
    const bare = { toolName: 'x_tool' };
    const email = new EmailApprovalChannel({
      to: 'a@example.com',
      sender: new FakeSender(true).send,
    });
    await expect(email.requestApproval(bare)).resolves.toBe(true);
    const teamsSender = new FakeSender(true);
    const teams = new TeamsApprovalChannel({
      webhookUrl: 'https://example.com/hook',
      sender: teamsSender.send,
    });
    await expect(teams.requestApproval(bare)).resolves.toBe(true);
    expect((teamsSender.payloads[0].card as { actions: unknown[] }).actions).toEqual([]);
    const pushSender = new FakeSender(true);
    const push = new MobilePushApprovalChannel({
      deviceTokens: ['t'],
      sender: pushSender.send,
    });
    await expect(push.requestApproval(bare)).resolves.toBe(true);
    expect((pushSender.payloads[0].data as { approve_url: unknown }).approve_url).toBeNull();
    await expect(
      email.requestApproval({ toolName: 'z_tool', params: { note: undefined } })
    ).resolves.toBe(true);
    const callback = createApprovalCallback(email);
    await expect(callback({ toolName: 'y_tool', params: undefined as never })).resolves.toBe(true);
  });

  it('validation', () => {
    const sender = new FakeSender(true).send;
    expect(() => new EmailApprovalChannel({ to: 'not-an-email', sender })).toThrow(
      /Invalid approver email/
    );
    expect(
      () => new TeamsApprovalChannel({ webhookUrl: 'http://example.com/hook', sender })
    ).toThrow(/https:\/\//);
    expect(() => new TelegramApprovalChannel({ chatId: ' ', sender })).toThrow(/chatId/);
    expect(() => new MobilePushApprovalChannel({ deviceTokens: [], sender })).toThrow(
      /device token/
    );
    expect(() => new MultiChannelApprovalChannel([])).toThrow(/at least one channel/);
    expect(
      () =>
        new MultiChannelApprovalChannel(
          [new EmailApprovalChannel({ to: 'a@example.com', sender })],
          'first' as never
        )
    ).toThrow(/Invalid multi-channel mode/);
  });

  it('deep redaction: nested secrets never reach the payload', async () => {
    const sender = new FakeSender(true);
    const channel = new EmailApprovalChannel({ to: 'ops@example.com', sender: sender.send });
    await expect(
      channel.requestApproval({
        toolName: 'update_user',
        params: {
          user: { name: 'Ada', password: 'hunter2' },
          headers: { Authorization: 'Bearer abc123' },
          items: [{ api_key: 'key-1' }],
        },
      })
    ).resolves.toBe(true);
    const body = sender.payloads[0].body as string;
    expect(body).not.toContain('hunter2');
    expect(body).not.toContain('abc123');
    expect(body).not.toContain('key-1');
    expect(body).toContain('[REDACTED]');
    expect(body).toContain('Ada');
  });

  it('callback forwards preview, risk and requester to every channel', async () => {
    const approvalRequest = {
      toolName: 'delete_user',
      description: 'Delete a user',
      params: { id: 1 },
      riskLevel: 'high' as const,
      requesterId: 'agent-7',
      preview: {
        toolName: 'delete_user',
        summary: 'Delete user 1 (ada@example.com)',
        changes: [
          { path: 'user.status', kind: 'update' as const, before: 'active', after: 'deleted' },
          { path: 'user.password', kind: 'set' as const, after: 'hunter2' },
        ],
        reversible: false,
        declared: true,
      },
    };
    const senders = [
      new FakeSender(true),
      new FakeSender(true),
      new FakeSender(true),
      new FakeSender(true),
    ];
    const channels = [
      new EmailApprovalChannel({ to: 'ops@example.com', sender: senders[0].send }),
      new TeamsApprovalChannel({
        webhookUrl: 'https://example.com/hook',
        sender: senders[1].send,
      }),
      new TelegramApprovalChannel({ chatId: '1', sender: senders[2].send }),
      new MobilePushApprovalChannel({ deviceTokens: ['t'], sender: senders[3].send }),
    ];
    for (const [index, channel] of channels.entries()) {
      await expect(createApprovalCallback(channel)(approvalRequest)).resolves.toBe(true);
      const payload = senders[index].payloads[0];
      const text = JSON.stringify(payload);
      expect(text).toContain('Delete user 1 (ada@example.com)');
      expect(text).toContain('user.status');
      expect(text).toContain('active');
      expect(text).toContain('deleted');
      expect(text).toContain('high');
      expect(text).toContain('agent-7');
      expect(text).not.toContain('hunter2');
      expect(payload.risk_level).toBe('high');
      expect(payload.requester_id).toBe('agent-7');
      const preview = payload.preview as { summary: string; changes: unknown[] };
      expect(preview.summary).toBe('Delete user 1 (ada@example.com)');
      expect(preview.changes).toHaveLength(2);
    }
    // Human-readable lines, not only structured fields.
    expect(senders[0].payloads[0].body).toContain('Risk: high');
    expect(senders[0].payloads[0].body).toContain('Requester: agent-7');
    expect(senders[0].payloads[0].body).toContain('Preview: Delete user 1');
    expect(senders[2].payloads[0].text).toContain('Preview: Delete user 1');
    expect(senders[3].payloads[0].body).toContain('Preview: Delete user 1');
    const pushData = senders[3].payloads[0].data as Record<string, unknown>;
    expect(pushData.risk_level).toBe('high');
    expect(pushData.requester_id).toBe('agent-7');
    expect(pushData.preview).toBeTruthy();
  });

  it('deep redaction: circular and over-deep params are bounded', () => {
    const circular: Record<string, unknown> = { name: 'x' };
    circular.self = circular;
    expect(redactParams(circular)).toEqual({ name: 'x', self: '[Circular]' });
    const circularArray: unknown[] = [];
    circularArray.push(circularArray);
    expect(redactParams({ list: circularArray })).toEqual({ list: ['[Circular]'] });
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i++) deep = { next: deep };
    expect(JSON.stringify(redactParams(deep))).toContain('[Truncated]');
    let deepArray: unknown = 1;
    for (let i = 0; i < 12; i++) deepArray = [deepArray];
    expect(JSON.stringify(redactParams({ deepArray }))).toContain('[Truncated]');
  });
});
