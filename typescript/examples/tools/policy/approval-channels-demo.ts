/**
 * Approval channels demo with mock senders (no live credentials).
 * Live delivery needs your own sender + credentials: mail (SMTP/API),
 * Teams incoming webhook, Telegram bot token + chat id, push device tokens.
 * Mirrors python/examples/native/policy/approval_channels_demo.py
 */
import {
  EmailApprovalChannel,
  MobilePushApprovalChannel,
  MultiChannelApprovalChannel,
  TeamsApprovalChannel,
  TelegramApprovalChannel,
  type ApprovalChannelRequest,
  type ApprovalSender,
} from '@matimo/core';

function mockSender(decision: string): ApprovalSender {
  return async (payload) => {
    console.log(`[${payload.channel}] ask sent for ${payload.tool_name}`);
    return { decision };
  };
}

const request: ApprovalChannelRequest = {
  toolName: 'stripe_create_refund',
  params: { amount: 75000, headers: { Authorization: 'Bearer sk-secret' } }, // nested secret, deep-redacted
  requestId: 'req-1',
  approveUrl: 'https://example.com/approve/req-1',
  denyUrl: 'https://example.com/deny/req-1',
};

const channels = [
  new EmailApprovalChannel({ to: 'ops@example.com', sender: mockSender('approved') }),
  new TeamsApprovalChannel({
    webhookUrl: 'https://outlook.office.com/webhook/demo',
    sender: mockSender('denied'),
  }),
  new TelegramApprovalChannel({ chatId: '12345', sender: mockSender('approved') }),
  new MobilePushApprovalChannel({
    deviceTokens: ['device-1'],
    sender: mockSender('approved'),
  }),
];

async function main(): Promise<void> {
  for (const channel of channels) {
    console.log(channel.channelName, '->', await channel.requestApproval(request));
  }
  const multi = new MultiChannelApprovalChannel(channels.slice(0, 2), 'any');
  console.log('multi(any) ->', await multi.requestApproval(request));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
