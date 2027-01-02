/**
 * `matimo demo` — genuine end-to-end run: real MatimoInstance, real
 * policy engine, local mock tools, scripted approver. No network, no
 * credentials, nothing mocked except the tools/approver the demo itself
 * labels as mocks.
 */
import { demoCommand, runDemo, DEMO_APPROVAL_LIMIT_USD } from '../../../src/commands/demo';

describe('matimo demo', () => {
  jest.setTimeout(30000);

  it('runs a read unasked, denies the $1,850 refund, approves the $42 refund', async () => {
    const result = await runDemo();

    expect(result.ok).toBe(true);
    expect(result.mock).toBe(true);
    expect(result.scriptedApprover).toBe(true);
    expect(result.approvalLimitUsd).toBe(DEMO_APPROVAL_LIMIT_USD);

    const [read, denied, approved] = result.steps;
    expect(read).toMatchObject({
      tool: 'demo_get_order',
      approvalAsked: false,
      approved: null,
      executed: true,
    });
    expect(read.result).toMatchObject({ order_id: 'ord_42', total_usd: 42, mock: true });

    expect(denied).toMatchObject({
      tool: 'demo_issue_refund',
      params: { order_id: 'ord_42', amount_usd: 1850 },
      approvalAsked: true,
      approved: false,
      executed: false,
    });
    expect(denied.error).toMatch(/rejected by approval handler/);

    expect(approved).toMatchObject({
      tool: 'demo_issue_refund',
      params: { order_id: 'ord_42', amount_usd: 42 },
      approvalAsked: true,
      approved: true,
      executed: true,
    });

    // The denied refund never reached the mock handler: exactly one
    // ledger entry, for the approved $42.
    expect(result.ledger).toEqual([
      expect.objectContaining({ amount_usd: 42, status: 'issued', mock: true }),
    ]);

    expect(result.auditEvents.map((e) => e.type)).toEqual([
      'tool:executed',
      'tool:approval_denied',
      'tool:approval_granted',
      'tool:executed',
    ]);
  });

  it('prints a labelled human-readable walkthrough', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation();
    try {
      await demoCommand([]);
      const out = info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(out).toContain('Local mock tools + a scripted approver');
      expect(out).toContain('DENIED');
      expect(out).toContain('APPROVED');
      expect(out).toContain('Demo passed');
    } finally {
      info.mockRestore();
    }
  });

  it('prints machine-readable JSON with --json', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation();
    try {
      await demoCommand(['--json']);
      const parsed = JSON.parse(String(info.mock.calls[0][0]));
      expect(parsed.ok).toBe(true);
      expect(parsed.steps).toHaveLength(3);
      expect(parsed.ledger).toHaveLength(1);
    } finally {
      info.mockRestore();
    }
  });

  it('rejects unknown options with exit 1', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation();
    const info = jest.spyOn(console, 'info').mockImplementation();
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    try {
      await expect(demoCommand(['--bogus'])).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledWith(1);
      expect(error.mock.calls.flat().join(' ')).toContain('Unknown demo option: --bogus');
    } finally {
      error.mockRestore();
      info.mockRestore();
      exit.mockRestore();
    }
  });
});
