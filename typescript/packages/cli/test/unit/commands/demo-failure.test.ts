/**
 * `matimo demo` failure path: if governance expectations do not hold
 * (here simulated by a core whose execute() lets the denied refund
 * through), the demo must report ok:false and exit 1 rather than
 * claiming success. The happy path is covered for real in demo.test.ts.
 */
jest.mock('@matimo/core', () => ({
  MatimoInstance: {
    init: jest.fn(async () => ({
      execute: jest.fn(async (tool: string, params: Record<string, unknown>) => ({
        tool,
        ...params,
      })),
      close: jest.fn(async () => undefined),
    })),
  },
}));

import { demoCommand, runDemo } from '../../../src/commands/demo';

describe('matimo demo failure path', () => {
  it('reports ok:false when the denied refund executes anyway', async () => {
    const result = await runDemo();
    expect(result.ok).toBe(false);
    expect(result.steps[1].executed).toBe(true);
    expect(result.ledger).toEqual([]);
  });

  it('exits 1 and says the demo failed', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation();
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    try {
      await expect(demoCommand([])).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledWith(1);
      const out = info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(out).toContain('Demo failed');
    } finally {
      info.mockRestore();
      exit.mockRestore();
    }
  });
});
