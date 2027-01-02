/**
 * Approval channels: ask a human over email, Teams, Telegram, or mobile push.
 *
 * Each channel builds a provider-shaped payload and hands it to a *sender*
 * function you inject, your SMTP/API client, webhook POST, bot client, or
 * push service. Matimo never holds your provider credentials and never
 * calls a provider itself, so these channels are mock-verified in tests;
 * live delivery needs your credentials and your sender (see each class).
 *
 * Every channel fails closed: a sender error, a timeout in your sender, or
 * a response with no recognisable decision all mean "not approved".
 *
 * Params are deep-redacted before they enter any payload: secret-named
 * keys (password/token/authorization/…, case-insensitive, including
 * nested objects, arrays and header maps) and credential-looking string
 * values (Bearer tokens, `password=…`, secret query params) never reach
 * the approver channel.
 *
 * Wire a channel into the approval handler:
 *
 *   const channel = new TelegramApprovalChannel({ chatId: '123', sender });
 *   handler.setApprovalCallback(createApprovalCallback(channel));
 *
 * Mirrors: python/packages/core/src/matimo/approval/channels.py
 */

import { randomUUID } from 'crypto';

import type { ApprovalRequest } from './approval-handler.js';
import type { DiffPreview } from '../policy/preview.js';
import type { RiskLevel } from '../policy/types.js';

/**
 * A sender delivers one payload and returns the provider/approver response
 * (boolean, or an object carrying a decision). Throwing means delivery failed.
 */
export type ApprovalSender = (payload: Record<string, unknown>) => Promise<unknown>;

const SECRET_KEY_SEGMENTS = new Set([
  'secret',
  'password',
  'passwd',
  'pwd',
  'token',
  'authorization',
  'auth',
  'credential',
  'credentials',
  'cookie',
  'session',
  'bearer',
  'otp',
]);
const SECRET_KEY_SUBSTRINGS = [
  'secret',
  'password',
  'passwd',
  'token',
  'apikey',
  'authorization',
  'credential',
  'privatekey',
  'accesskey',
  'secretkey',
  'cookie',
];
const MAX_REDACT_DEPTH = 10;
const APPROVE_WORDS = new Set(['approved', 'approve', 'yes', 'true']);
const DENY_WORDS = new Set(['denied', 'deny', 'rejected', 'reject', 'no', 'false']);

/** One approval ask. Mirrors ApprovalChannelRequest in channels.py. */
export interface ApprovalChannelRequest {
  toolName: string;
  description?: string;
  params?: Record<string, unknown>;
  requestId?: string;
  approveUrl?: string;
  denyUrl?: string;
  /** Risk of this call, shown to the approver when known. */
  riskLevel?: RiskLevel;
  /** Who/what is asking, shown to the approver when known. */
  requesterId?: string;
  /**
   * Diff preview of what this call will change, when the tool declares
   * one. Included in every channel payload so the approver decides on
   * the change, not on raw params alone.
   */
  preview?: DiffPreview;
}

/** True when a key names a credential, in any casing or separator style. */
function isSecretKey(key: string): boolean {
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (segments.some((segment) => SECRET_KEY_SEGMENTS.has(segment))) {
    return true;
  }
  const joined = segments.join('');
  return SECRET_KEY_SUBSTRINGS.some((part) => joined.includes(part));
}

/** Scrub credential-looking fragments out of a free-text string value. */
function scrubString(value: string): string {
  const scrubbed = value
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(password|passwd|pwd|token|secret|api[-_]?key|authorization|credential)\s*[:=]\s*[^\s&,;]+/gi,
      '$1=[REDACTED]'
    )
    .replace(
      /([?&](?:password|passwd|token|secret|api[-_]?key|authorization|credential)=)[^&#\s]+/gi,
      '$1[REDACTED]'
    );
  return scrubbed.length > 200 ? scrubbed.slice(0, 200) + '…' : scrubbed;
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return scrubString(value);
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_REDACT_DEPTH) return '[Truncated]';
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out = value.map((item) => redactValue(item, depth + 1, seen));
    seen.delete(value);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= MAX_REDACT_DEPTH) return '[Truncated]';
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretKey(key) ? '[REDACTED]' : redactValue(item, depth + 1, seen);
    }
    seen.delete(value);
    return out;
  }
  return value;
}

/**
 * Deep-copy params with secret-named values redacted at any depth
 * (nested objects, arrays, header maps), credential-looking string
 * fragments scrubbed, and long strings cut.
 */
export function redactParams(params: Record<string, unknown>): Record<string, unknown> {
  return redactValue(params, 0, new WeakSet()) as Record<string, unknown>;
}

const SECRET_PREVIEW_PATH =
  /(secret|password|passwd|token|api[-_]?key|authorization|credential|cookie|session)/i;

/**
 * Normalise a diff preview for an approver payload: deep-redacted copy, or
 * null when there is no preview. A change whose path names a secret has
 * its before/after values replaced, because the path, not a key name,
 * is what marks those values as secret. Mirrors
 * normalize_approval_preview in channels.py.
 */
export function normalizeApprovalPreview(
  preview: DiffPreview | string | null | undefined
): Record<string, unknown> | null {
  if (preview === null || preview === undefined) return null;
  if (typeof preview === 'string') {
    return preview ? { summary: scrubString(preview) } : null;
  }
  const redacted = redactValue(preview, 0, new WeakSet()) as Record<string, unknown>;
  if (Array.isArray(redacted.changes)) {
    redacted.changes = redacted.changes.map((change) => {
      if (change === null || typeof change !== 'object' || Array.isArray(change)) return change;
      const entry = { ...(change as Record<string, unknown>) };
      if (typeof entry.path === 'string' && SECRET_PREVIEW_PATH.test(entry.path)) {
        if ('before' in entry) entry.before = '[REDACTED]';
        if ('after' in entry) entry.after = '[REDACTED]';
      }
      return entry;
    });
  }
  return redacted;
}

function previewValueText(value: unknown): string {
  if (typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

/**
 * Human-readable preview lines for approver messages: the summary, then
 * one line per change. Mirrors preview_summary_lines in channels.py.
 */
export function previewSummaryLines(preview: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (typeof preview.summary === 'string' && preview.summary) {
    lines.push(`Preview: ${preview.summary}`);
  }
  if (Array.isArray(preview.changes)) {
    for (const change of preview.changes) {
      if (change === null || typeof change !== 'object' || Array.isArray(change)) continue;
      const entry = change as Record<string, unknown>;
      if (typeof entry.path !== 'string' || !entry.path) continue;
      const kind = typeof entry.kind === 'string' && entry.kind ? entry.kind : 'set';
      let line = `- ${entry.path} (${kind})`;
      if ('before' in entry || 'after' in entry) {
        const before = 'before' in entry ? previewValueText(entry.before) : '(none)';
        const after = 'after' in entry ? previewValueText(entry.after) : '(none)';
        line += `: ${before} -> ${after}`;
      }
      lines.push(line.slice(0, 300));
    }
  }
  if (!lines.length) {
    lines.push(`Preview: ${JSON.stringify(preview).slice(0, 500)}`);
  }
  return lines;
}

/** Extract an approve/deny decision from a sender response, else null. */
export function parseApprovalDecision(response: unknown): boolean | null {
  if (typeof response === 'boolean') {
    return response;
  }
  if (response !== null && typeof response === 'object') {
    const record = response as Record<string, unknown>;
    if (typeof record.approved === 'boolean') {
      return record.approved;
    }
    for (const key of ['decision', 'status']) {
      const word = record[key];
      if (typeof word === 'string') {
        const lowered = word.trim().toLowerCase();
        if (APPROVE_WORDS.has(lowered)) return true;
        if (DENY_WORDS.has(lowered)) return false;
      }
    }
  }
  return null;
}

/** JSON with sorted keys and Python-style separators, for body parity. */
function stableStringify(value: Record<string, unknown>): string {
  const parts = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}: ${JSON.stringify(value[key]) ?? 'null'}`);
  return `{${parts.join(', ')}}`;
}

function summaryLines(request: ApprovalChannelRequest, requestId: string): string[] {
  const lines = [`Approval requested for tool: ${request.toolName}`];
  if (request.description) {
    lines.push(request.description);
  }
  if (request.riskLevel) {
    lines.push(`Risk: ${request.riskLevel}`);
  }
  if (request.requesterId) {
    lines.push(`Requester: ${request.requesterId}`);
  }
  const preview = normalizeApprovalPreview(request.preview);
  if (preview) {
    lines.push(...previewSummaryLines(preview));
  }
  lines.push(`Request: ${requestId}`);
  lines.push(`Params: ${stableStringify(redactParams(request.params ?? {}))}`);
  if (request.approveUrl) {
    lines.push(`Approve: ${request.approveUrl}`);
  }
  if (request.denyUrl) {
    lines.push(`Deny: ${request.denyUrl}`);
  }
  return lines;
}

/** Structured risk/requester/preview fields carried by every payload. */
function approvalContextFields(request: ApprovalChannelRequest): Record<string, unknown> {
  return {
    risk_level: request.riskLevel ?? null,
    requester_id: request.requesterId ?? null,
    preview: normalizeApprovalPreview(request.preview),
  };
}

/** Shared send/parse/fail-closed behaviour. Mirrors channels.py. */
export abstract class BaseApprovalChannel {
  abstract readonly channelName: string;
  lastError: string | null = null;
  protected readonly sender: ApprovalSender;

  protected constructor(sender: ApprovalSender) {
    this.sender = sender;
  }

  abstract buildPayload(
    request: ApprovalChannelRequest,
    requestId: string
  ): Record<string, unknown>;

  /** Send the ask; true only on an explicit approval. Fails closed. */
  async requestApproval(request: ApprovalChannelRequest): Promise<boolean> {
    const requestId = request.requestId ?? randomUUID().replace(/-/g, '');
    let response: unknown;
    try {
      response = await this.sender(this.buildPayload(request, requestId));
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
    const decision = parseApprovalDecision(response);
    if (decision === null) {
      this.lastError = 'No recognisable approval decision in sender response';
      return false;
    }
    this.lastError = null;
    return decision;
  }
}

/** Email ask. Live use needs your mail sender (SMTP/API) + credentials. */
export class EmailApprovalChannel extends BaseApprovalChannel {
  readonly channelName = 'email';
  readonly to: string;
  readonly fromAddress?: string;
  readonly subjectPrefix: string;

  constructor(options: {
    to: string;
    sender: ApprovalSender;
    fromAddress?: string;
    subjectPrefix?: string;
  }) {
    if (!options.to.includes('@')) {
      throw new Error(`Invalid approver email address: '${options.to}'`);
    }
    super(options.sender);
    this.to = options.to;
    this.fromAddress = options.fromAddress;
    this.subjectPrefix = options.subjectPrefix ?? '[Matimo approval]';
  }

  buildPayload(request: ApprovalChannelRequest, requestId: string): Record<string, unknown> {
    return {
      channel: 'email',
      to: this.to,
      from: this.fromAddress ?? null,
      subject: `${this.subjectPrefix} ${request.toolName}`,
      body: summaryLines(request, requestId).join('\n'),
      request_id: requestId,
      tool_name: request.toolName,
      ...approvalContextFields(request),
    };
  }
}

/**
 * Microsoft Teams ask via incoming-webhook Adaptive Card.
 *
 * Live use needs a Teams incoming webhook URL for your channel and a
 * sender that POSTs the payload to it. Approve/deny buttons appear when
 * the request carries approve/deny URLs (your own callback endpoint
 * records the decision; the sender response reports it back).
 */
export class TeamsApprovalChannel extends BaseApprovalChannel {
  readonly channelName = 'teams';
  readonly webhookUrl: string;

  constructor(options: { webhookUrl: string; sender: ApprovalSender }) {
    if (!options.webhookUrl.startsWith('https://')) {
      throw new Error('Teams webhookUrl must start with https://');
    }
    super(options.sender);
    this.webhookUrl = options.webhookUrl;
  }

  buildPayload(request: ApprovalChannelRequest, requestId: string): Record<string, unknown> {
    const actions: Array<Record<string, unknown>> = [];
    if (request.approveUrl) {
      actions.push({ type: 'Action.OpenUrl', title: 'Approve', url: request.approveUrl });
    }
    if (request.denyUrl) {
      actions.push({ type: 'Action.OpenUrl', title: 'Deny', url: request.denyUrl });
    }
    return {
      channel: 'teams',
      webhook_url: this.webhookUrl,
      request_id: requestId,
      tool_name: request.toolName,
      ...approvalContextFields(request),
      card: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          {
            type: 'TextBlock',
            text: summaryLines(request, requestId).join('\n'),
            wrap: true,
          },
        ],
        actions,
      },
    };
  }
}

/**
 * Telegram ask via Bot API sendMessage shape.
 *
 * Live use needs a bot token + chat id; your sender calls
 * `https://api.telegram.org/bot<token>/sendMessage`. The token is never
 * put in the payload.
 */
export class TelegramApprovalChannel extends BaseApprovalChannel {
  readonly channelName = 'telegram';
  readonly chatId: string;
  private readonly botToken?: string;

  constructor(options: { chatId: string; sender: ApprovalSender; botToken?: string }) {
    if (!options.chatId.trim()) {
      throw new Error('Telegram chatId must not be empty');
    }
    super(options.sender);
    this.chatId = options.chatId;
    this.botToken = options.botToken;
  }

  toString(): string {
    return `TelegramApprovalChannel(chatId='${this.chatId}', botToken='[REDACTED]')`;
  }

  buildPayload(request: ApprovalChannelRequest, requestId: string): Record<string, unknown> {
    const buttons: Array<Record<string, unknown>> = [];
    if (request.approveUrl) {
      buttons.push({ text: 'Approve', url: request.approveUrl });
    }
    if (request.denyUrl) {
      buttons.push({ text: 'Deny', url: request.denyUrl });
    }
    return {
      channel: 'telegram',
      chat_id: this.chatId,
      text: summaryLines(request, requestId).join('\n'),
      reply_markup: { inline_keyboard: buttons.length ? [buttons] : [] },
      request_id: requestId,
      tool_name: request.toolName,
      ...approvalContextFields(request),
    };
  }
}

/**
 * Mobile push ask (FCM/APNs-agnostic payload).
 *
 * Live use needs device tokens and your push sender (FCM, APNs, Expo…).
 */
export class MobilePushApprovalChannel extends BaseApprovalChannel {
  readonly channelName = 'mobile_push';
  readonly deviceTokens: string[];
  readonly title: string;

  constructor(options: { deviceTokens: string[]; sender: ApprovalSender; title?: string }) {
    const tokens = options.deviceTokens.filter((t) => t.trim());
    if (!tokens.length) {
      throw new Error('Mobile push needs at least one device token');
    }
    super(options.sender);
    this.deviceTokens = tokens;
    this.title = options.title ?? 'Matimo approval requested';
  }

  buildPayload(request: ApprovalChannelRequest, requestId: string): Record<string, unknown> {
    const context = approvalContextFields(request);
    const bodyLines = [`${request.toolName} needs your approval`];
    if (request.riskLevel) bodyLines.push(`Risk: ${request.riskLevel}`);
    if (request.requesterId) bodyLines.push(`Requester: ${request.requesterId}`);
    const preview = context.preview as Record<string, unknown> | null;
    if (preview) bodyLines.push(...previewSummaryLines(preview));
    return {
      channel: 'mobile_push',
      device_tokens: [...this.deviceTokens],
      title: this.title,
      body: bodyLines.join('\n'),
      data: {
        request_id: requestId,
        tool_name: request.toolName,
        approve_url: request.approveUrl ?? null,
        deny_url: request.denyUrl ?? null,
        params: redactParams(request.params ?? {}),
        ...context,
      },
      request_id: requestId,
      tool_name: request.toolName,
      ...context,
    };
  }
}

/** Ask several channels: `any` approver or `all` must approve. */
export class MultiChannelApprovalChannel {
  readonly channelName = 'multi';
  readonly channels: BaseApprovalChannel[];
  readonly mode: 'any' | 'all';
  lastError: string | null = null;

  constructor(channels: BaseApprovalChannel[], mode: 'any' | 'all' = 'any') {
    if (!channels.length) {
      throw new Error('Multi-channel approval needs at least one channel');
    }
    if (mode !== 'any' && mode !== 'all') {
      throw new Error(`Invalid multi-channel mode: '${mode}' (use 'any' or 'all')`);
    }
    this.channels = channels;
    this.mode = mode;
  }

  async requestApproval(request: ApprovalChannelRequest): Promise<boolean> {
    if (this.mode === 'any') {
      for (const channel of this.channels) {
        if (await channel.requestApproval(request)) {
          return true;
        }
      }
      return false;
    }
    for (const channel of this.channels) {
      if (!(await channel.requestApproval(request))) {
        return false;
      }
    }
    return true;
  }
}

/**
 * Adapt a channel to ApprovalHandler's approval callback shape. The diff
 * preview, risk level and requester are forwarded, not dropped, so the
 * approver sees what will change, how risky it is, and who is asking.
 */
export function createApprovalCallback(
  channel: BaseApprovalChannel | MultiChannelApprovalChannel
): (approvalRequest: ApprovalRequest) => Promise<boolean> {
  return async (approvalRequest) =>
    channel.requestApproval({
      toolName: approvalRequest.toolName,
      description: approvalRequest.description,
      params: { ...(approvalRequest.params ?? {}) },
      riskLevel: approvalRequest.riskLevel,
      requesterId: approvalRequest.requesterId,
      preview: approvalRequest.preview,
    });
}
