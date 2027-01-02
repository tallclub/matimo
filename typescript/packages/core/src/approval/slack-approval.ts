/**
 * Slack approval channel (feature 9), mock-first.
 *
 * `MockSlackClient` needs no token and no network: it records the Block Kit
 * message Matimo would post, and a test/example simulates the button click
 * via `SlackApprovalHandler.handleAction(...)`. That is the demo/CI path.
 *
 * Live mode (`createSlackWebClient`) posts via Slack's `chat.postMessage`
 * and DOES require a real bot token (`SLACK_BOT_TOKEN`, scopes:
 * `chat:write`) plus a Slack app interactivity endpoint that forwards the
 * button payload to `handleAction`. `requiresRealSlackToken` on each client
 * says which mode you are in, the mock never pretends to be live.
 *
 * WARNING, signature verification is the host's job: `handleAction` trusts
 * the payload object it is given and does NOT verify that it came from
 * Slack. Before calling it in live mode, the host endpoint MUST verify the
 * `x-slack-signature` header against the raw request body and the Slack
 * app signing secret (not the bot token), for example with
 * `verifySlackSignature(...)` below, and reject the request when
 * verification fails. Without that check, anyone who can reach the
 * endpoint and learn or guess a request id can forge an approval. Request
 * ids are random UUIDs, not sequential, but that is defence in depth, not
 * a substitute for signature verification.
 *
 * Mirrors python/packages/core/src/matimo/approval/slack_approval.py.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

import type { ApprovalCallback, ApprovalRequest } from './approval-handler.js';
import { redactSecrets } from '../policy/audit-sink.js';
import { normalizeApprovalPreview, previewSummaryLines } from './channels.js';

export const SLACK_APPROVE_ACTION = 'matimo_approve';
export const SLACK_DENY_ACTION = 'matimo_deny';

/** Default replay window for Slack signatures, in seconds (Slack guidance). */
export const SLACK_SIGNATURE_TOLERANCE_SECONDS = 300;

export interface VerifySlackSignatureOptions {
  /** Slack app signing secret. This is not the bot token. */
  signingSecret: string;
  /** Value of the `x-slack-signature` header, for example `v0=...`. */
  signature: string | undefined | null;
  /** Value of the `x-slack-request-timestamp` header (Unix seconds). */
  timestamp: string | number | undefined | null;
  /**
   * Exact raw request body bytes as received. Do not parse and
   * re-serialise the JSON or form payload first: the signature covers the
   * raw bytes, and re-serialisation changes them.
   */
  rawBody: string | Buffer | Uint8Array;
  /** Replay window in seconds. Default 300. Must be finite and >= 0. */
  toleranceSeconds?: number;
  /** Current Unix time in seconds. Injectable for tests. */
  nowSeconds?: number;
}

/**
 * Verify a Slack interactivity request signature (`x-slack-signature`).
 *
 * The host endpoint MUST call this (or an equivalent check) on the raw
 * request body before forwarding any payload to
 * `SlackApprovalHandler.handleAction`, and MUST reject the request when
 * this returns false. `handleAction` itself performs no signature
 * verification. Returns false, never throws, for a missing or empty
 * signing secret, a missing or malformed signature or timestamp, a stale
 * or future timestamp outside the tolerance window, or a signature that
 * does not match. The comparison is constant time.
 *
 * Mirrors verify_slack_signature in slack_approval.py.
 */
export function verifySlackSignature(options: VerifySlackSignatureOptions): boolean {
  const tolerance = options.toleranceSeconds ?? SLACK_SIGNATURE_TOLERANCE_SECONDS;
  if (!options.signingSecret || !Number.isFinite(tolerance) || tolerance < 0) return false;
  if (typeof options.signature !== 'string') return false;
  const match = /^v0=([0-9a-fA-F]{64})$/.exec(options.signature.trim());
  if (!match) return false;
  const timestampText =
    typeof options.timestamp === 'number'
      ? String(options.timestamp)
      : typeof options.timestamp === 'string'
        ? options.timestamp.trim()
        : '';
  if (!/^\d+$/.test(timestampText)) return false;
  const timestamp = Number(timestampText);
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(now) || Math.abs(now - timestamp) > tolerance) return false;
  const body =
    typeof options.rawBody === 'string' ? Buffer.from(options.rawBody, 'utf8') : options.rawBody;
  const expected = createHmac('sha256', options.signingSecret)
    .update(`v0:${timestampText}:`, 'utf8')
    .update(body)
    .digest();
  const provided = Buffer.from(match[1], 'hex');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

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
 * falling back to the mock, a governance channel must not fake delivery.
 */
export function createSlackWebClient(options: SlackWebClientOptions = {}): SlackClient {
  const token = options.token ?? process.env.SLACK_BOT_TOKEN;
  if (!token) {
    throw new Error(
      'Slack live mode requires a real bot token: pass { token } or set SLACK_BOT_TOKEN ' +
        '(chat:write scope). Use MockSlackClient for demos/tests, it needs no token.'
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
  const header = `:lock: Approval needed: \`${request.toolName}\`${mentions ? `, ${mentions}` : ''}`;
  const lines = [header];
  if (request.description) lines.push(request.description);
  if (request.riskLevel) lines.push(`Risk: *${request.riskLevel}*`);
  if (request.requesterId) lines.push(`Requester: ${request.requesterId}`);
  const preview = normalizeApprovalPreview(request.preview);
  if (preview) {
    lines.push(...previewSummaryLines(preview).slice(0, 12));
  }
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
  /**
   * Custom request id generator. Default is a random UUID. A custom
   * generator must also return unguessable ids: sequential ids let an
   * attacker who reaches an unverified endpoint guess pending requests.
   */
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
 * In live mode the endpoint MUST verify `x-slack-signature` on the raw
 * request body first (see `verifySlackSignature`): `handleAction` does
 * not verify signatures and trusts the payload it is handed.
 */
export class SlackApprovalHandler {
  private readonly pending = new Map<string, Pending>();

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
    const requestId = this.options.idGen?.() ?? `req-${randomUUID()}`;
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
   * actions, or users outside `approverIds`, a stray click never approves.
   *
   * WARNING: this does not verify the Slack signature. In live mode the
   * host MUST verify `x-slack-signature` against the raw request body
   * (see `verifySlackSignature`) before calling this, or anyone who can
   * reach the endpoint can forge an approval payload.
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
