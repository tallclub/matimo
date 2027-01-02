/**
 * stripe_create_refund execution: approved call reaches the (mocked) HTTP layer
 * with the right method, URL, credential header and body; a denied call
 * never reaches it. No real network, no real credentials.
 */
import axios from 'axios';
jest.mock('axios');

import * as path from 'path';
import { MatimoInstance } from '../../../core/src/matimo-instance';

describe('stripe_create_refund execution', () => {
  const mockedAxios = axios as jest.Mocked<typeof axios>;
  const toolsPath = path.join(__dirname, '../../tools');

  beforeAll(() => {
    process.env.MATIMO_STRIPE_API_KEY = 'test-token';
    mockedAxios.request = jest.fn().mockResolvedValue({
      status: 200,
      data: { id: 'ok_1' },
      headers: {},
    });
  });

  afterAll(() => {
    delete process.env.MATIMO_STRIPE_API_KEY;
    jest.resetAllMocks();
  });

  it('approved: sends the governed write with env credential', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => true,
    });
    const result = (await matimo.execute('stripe_create_refund', {
      charge: 'ch_123',
      amount: 4200,
    })) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(mockedAxios.request).toHaveBeenCalledTimes(1);
    const callArg = mockedAxios.request.mock.calls[0][0] as Record<string, unknown>;
    expect(callArg.method).toBe('POST');
    expect(callArg.url).toBe('https://api.stripe.com/v1/refunds');
    const headers = callArg.headers as Record<string, unknown>;
    expect(headers['Authorization']).toBe('Bearer test-token');
    expect(String(callArg.data)).toContain('charge=ch_123');
    expect(String(callArg.data)).toContain('amount=4200');
    await matimo.close();
  });

  it('denied: approval refusal means no HTTP call at all', async () => {
    (mockedAxios.request as jest.Mock).mockClear();
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => false,
    });
    await expect(
      matimo.execute('stripe_create_refund', { charge: 'ch_123', amount: 4200 })
    ).rejects.toThrow(/rejected by approval handler/);
    expect(mockedAxios.request).not.toHaveBeenCalled();
    await matimo.close();
  });
});
