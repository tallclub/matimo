/**
 * Slack approval channel (feature 9) — mock-first.
 *
 * `MockSlackClient` needs no token and no network: it records the Block Kit
 * message Matimo would post, and a test/example simulates the button click
 * via `SlackApprovalHandler.handleAction(...)`. That is the demo/CI path.
 *
 * Live mode (`createSlackWebClient`) posts via Slack's `chat.postMessage`
 * and DOES require a real bot token (`SLACK_BOT_TOKEN`, scopes:
 * `chat:write`) plus a Slack app interactivity endpoint that forwards the
 * button payload to `handleAction`. `requiresRealSlackToken` on each client
 * says which mode you are in — the mock never pretends to be live.
 *
 * Mirrors python/packages/core/src/matimo/approval/slack_approval.py.
 */

import type { ApprovalCallback, ApprovalRequest } from './approval-handler.js';
import { redactSecrets } from '../policy/audit-sink.js';

export const SLACK_APPROVE_ACTION = 'matimo_approve';
export const SLACK_DENY_ACTION = 'matimo_deny';

export interface SlackPostMessage {
  channel: string;
  text: string;
  blocks: unknown[];
}

export interface SlackClient {
  /** True only for the live Web API client; the mock is always false. */
  readonly requiresRealSlackToken: boolean;
  postMessage(message: SlackPostMessage): Promise<{ channel: string; ts: string }>;
}

export interface RecordedSlackMessage extends SlackPostMessage {
  ts: string;
}

/** In-memory Slack stand-in: records messages, sends nothing anywhere. */
export class MockSlackClient implements SlackClient {
  readonly requiresRealSlackToken = false;
  readonly messages: RecordedSlackMessage[] = [];
  private counter = 0;

  async postMessage(message: SlackPostMessage): Promise<{ channel: string; ts: string }> {
    const ts = `mock-${++this.counter}`;
    this.messages.push({ ...message, ts });
    return { channel: message.channel, ts };
  }
}

export interface SlackWebClientOptions {
  /** Bot token (`xoxb-…`). Defaults to process.env.SLACK_BOT_TOKEN. */
  token?: string;
  /** Injectable fetch for tests. */
  fetchFn?: typeof fetch;
  apiBaseUrl?: string;
}

/**
 * Live Slack Web API client. Throws without a token rather than silently
 * falling back to the mock — a governance channel must not fake delivery.
 */
export function createSlackWebClient(options: SlackWebClientOptions = {}): SlackClient {
  const token = options.token ?? process.env.SLACK_BOT_TOKEN;
  if (!token) {
    throw new Error(
      'Slack live mode requires a real bot token: pass { token } or set SLACK_BOT_TOKEN ' +
        '(chat:write scope). Use MockSlackClient for demos/tests — it needs no token.'
    );
  }
  const fetchFn = options.fetchFn ?? fetch;
  const base = (options.apiBaseUrl ?? 'https://slack.com/api').replace(/\/$/, '');
  return {
    requiresRealSlackToken: true,
    async postMessage(message) {
      const response = await fetchFn(`${base}/chat.postMessage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(message),
      });
      const body = (await response.json()) as {
        ok?: boolean;
        error?: string;
        channel?: string;
        ts?: string;
      };
      if (!response.ok || !body.ok) {
        throw new Error(`Slack chat.postMessage failed: ${body.error ?? response.status}`);
      }
      return { channel: body.channel ?? message.channel, ts: body.ts ?? '' };
    },
  };
}

/** Block Kit payload for one approval request. Secrets in params are redacted. */
export function buildSlackApprovalBlocks(
  request: ApprovalRequest,
  requestId: string,
  approverIds: string[] = []
): unknown[] {
  const mentions = approverIds.map((id) => `<@${id}>`).join(' ');
  const params = JSON.stringify(redactSecrets(request.params ?? {}), null, 2).slice(0, 1500);
  const header = `:lock: Approval needed: \`${request.toolName}\`${mentions ? ` — ${mentions}` : ''}`;
  const lines = [header];
  if (request.description) lines.push(request.description);
  if (request.riskLevel) lines.push(`Risk: *${request.riskLevel}*`);
  lines.push('```' + params + '```');
  return [
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    {
      type: 'actions',
      block_id: `matimo-approval-${requestId}`,
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Approve' },
          style: 'primary',
          action_id: SLACK_APPROVE_ACTION,
          value: requestId,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Deny' },
          style: 'danger',
          action_id: SLACK_DENY_ACTION,
          value: requestId,
        },
      ],
    },
  ];
}

/** The slice of a Slack interactivity payload this handler reads. */
export interface SlackActionPayload {
  user?: { id?: string };
  actions?: Array<{ action_id?: string; value?: string }>;
}

export interface SlackApprovalOptions {
  client: SlackClient;
  channel: string;
  /** Slack user ids allowed to decide. Empty = anyone in the channel (not recommended). */
  approverIds?: string[];
  /** Seconds to wait for a click before denying (default 3600). */
  timeoutSeconds?: number;
  idGen?: () => string;
  onDecision?: (info: { requestId: string; userId: string; approved: boolean }) => void;
}

interface Pending {
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Two-person rule: this id may deny, but never approve, its own request. */
  requesterId?: string;
}

/**
 * Posts approval requests to Slack and resolves them from button clicks.
 * `callback` plugs into Matimo as `onApproval`; your Slack interactivity
 * endpoint (live mode) or your test (mock mode) calls `handleAction`.
 */
export class SlackApprovalHandler {
  private readonly pending = new Map<string, Pending>();
  private counter = 0;

  constructor(private readonly options: SlackApprovalOptions) {
    const timeout = options.timeoutSeconds ?? 3600;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new Error('SlackApprovalHandler timeoutSeconds must be a finite number > 0');
    }
  }

  /** True when this handler will talk to real Slack (token required). */
  get requiresRealSlackToken(): boolean {
    return this.options.client.requiresRealSlackToken;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  readonly callback: ApprovalCallback = async (request) => {
    const requestId = this.options.idGen?.() ?? `req-${++this.counter}`;
    const timeoutMs = (this.options.timeoutSeconds ?? 3600) * 1000;
    const decision = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(false); // silence is denial
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pending.set(requestId, { resolve, timer, requesterId: request.requesterId });
    });
    try {
      await this.options.client.postMessage({
        channel: this.options.channel,
        text: `Approval needed: ${request.toolName}`,
        blocks: buildSlackApprovalBlocks(request, requestId, this.options.approverIds ?? []),
      });
    } catch (error) {
      const entry = this.pending.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
      }
      throw error;
    }
    return decision;
  };

  /**
   * Resolve a pending request from a Slack button payload.
   * Returns false (and changes nothing) for unknown requests, unknown
   * actions, or users outside `approverIds` — a stray click never approves.
   */
  handleAction(payload: SlackActionPayload): boolean {
    const action = payload.actions?.[0];
    const userId = payload.user?.id ?? '';
    if (!action?.value || !userId) return false;
    if (action.action_id !== SLACK_APPROVE_ACTION && action.action_id !== SLACK_DENY_ACTION) {
      return false;
    }
    const allowed = this.options.approverIds ?? [];
    if (allowed.length && !allowed.includes(userId)) return false;
    const entry = this.pending.get(action.value);
    if (!entry) return false;
    // Two-person rule: the requester clicking Approve on their own request
    // changes nothing; the request stays pending for a real approver.
    if (action.action_id === SLACK_APPROVE_ACTION && entry.requesterId === userId) return false;
    this.pending.delete(action.value);
    clearTimeout(entry.timer);
    const approved = action.action_id === SLACK_APPROVE_ACTION;
    this.options.onDecision?.({ requestId: action.value, userId, approved });
    entry.resolve(approved);
    return true;
  }
}
