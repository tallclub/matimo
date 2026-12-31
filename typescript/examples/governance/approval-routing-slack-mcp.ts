/**
 * Features 8–10 demo — no keys, no network, no real Slack token.
 *
 *   cd typescript && pnpm install && pnpm build
 *   npx tsx examples/governance/approval-routing-slack-mcp.ts
 *
 * 8. Approver routing: a $1,850 refund routes to the ops lead; she is
 *    silent past the (demo-shortened) SLA, so it escalates to finance.
 * 9. Slack approval (mock): the Block Kit message is recorded in memory
 *    and a simulated button click decides. Live Slack needs a real
 *    SLACK_BOT_TOKEN + interactivity endpoint — see docs.
 * 10. MCP client governance: a fake third-party MCP server's read tool
 *    runs unasked, its write tool needs approval, its delete tool is
 *    hidden from the agent entirely.
 */
import {
  MockSlackClient,
  SlackApprovalHandler,
  createRoutedApprovalCallback,
  governMcpClient,
  SLACK_APPROVE_ACTION,
} from '@matimo/core';

async function main(): Promise<void> {
  // --- 9. Slack mock as the finance approver's channel -------------------
  const slack = new MockSlackClient(); // requiresRealSlackToken === false
  const slackHandler = new SlackApprovalHandler({
    client: slack,
    channel: '#approvals',
    approverIds: ['U_FINANCE'],
  });

  // --- 8. Routing + SLA + escalation --------------------------------------
  const onApproval = createRoutedApprovalCallback({
    routes: [
      {
        name: 'big-refunds',
        toolPattern: 'issue_refund',
        amountParam: 'amount',
        minAmount: 1000,
        slaSeconds: 1, // demo SLA; production would be e.g. 4 * 3600
        tiers: [{ approvers: ['ops-lead'] }, { approvers: ['finance'] }],
      },
    ],
    approvers: {
      // Ops lead never answers (on leave) → SLA breach → escalation.
      'ops-lead': () => new Promise<boolean>(() => undefined),
      finance: (request) => slackHandler.callback(request),
    },
    onEvent: (e) =>
      console.log(`[routing] ${e.type}${e.tier !== undefined ? ` tier=${e.tier}` : ''}`),
  });

  const decision = onApproval({
    toolName: 'issue_refund',
    description: 'Refund $1,850 charged to the wrong card',
    params: { amount: 1850, card_last4: '4242' },
    riskLevel: 'high',
    requesterId: 'support-agent-7',
  });

  // Simulate finance clicking Approve in Slack (mock: no token, no network).
  const clicker = setInterval(() => {
    const clicked = slackHandler.handleAction({
      user: { id: 'U_FINANCE' },
      actions: [{ action_id: SLACK_APPROVE_ACTION, value: 'req-1' }],
    });
    if (clicked) clearInterval(clicker);
  }, 100);

  console.log('refund approved:', await decision);
  console.log('slack messages posted (mock):', slack.messages.length);

  // --- 10. Govern a third-party MCP server --------------------------------
  const thirdParty = {
    listTools: async () => ({
      tools: [
        { name: 'search_issues', annotations: { readOnlyHint: true } },
        { name: 'create_issue' },
        { name: 'delete_repository', annotations: { destructiveHint: true } },
      ],
    }),
    callTool: async (name: string) => ({ ok: name }),
  };
  const governed = governMcpClient(thirdParty, {
    serverName: 'github-mcp',
    denyTools: ['delete_*'],
    onApproval: async (r) => {
      console.log(`[mcp] approval asked for ${r.toolName} (risk=${r.riskLevel})`);
      return true;
    },
    onEvent: (e) => console.log(`[mcp] ${e.type} ${e.toolName ?? ''}`),
  });
  console.log(
    'visible tools:',
    (await governed.listTools()).map((t) => t.name)
  );
  console.log(await governed.callTool('search_issues', { q: 'bug' })); // read: unasked
  console.log(await governed.callTool('create_issue', { title: 'hi' })); // write: approved
  try {
    await governed.callTool('delete_repository', {});
  } catch (error) {
    console.log('delete blocked:', (error as Error).message);
  }
}

void main();
