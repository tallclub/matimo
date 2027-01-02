/**
 * shopify_cancel_order execution: approved call reaches the (mocked) HTTP layer
 * with the right method, URL, credential header and body; a denied call
 * never reaches it. No real network, no real credentials.
 */
import axios from 'axios';
jest.mock('axios');

import * as path from 'path';
import { MatimoInstance } from '../../../core/src/matimo-instance';

describe('shopify_cancel_order execution', () => {
  const mockedAxios = axios as jest.Mocked<typeof axios>;
  const toolsPath = path.join(__dirname, '../../tools');

  beforeAll(() => {
    process.env.MATIMO_SHOPIFY_ACCESS_TOKEN = 'test-token';
    mockedAxios.request = jest.fn().mockResolvedValue({
      status: 200,
      data: { id: 'ok_1' },
      headers: {},
    });
  });

  afterAll(() => {
    delete process.env.MATIMO_SHOPIFY_ACCESS_TOKEN;
    jest.resetAllMocks();
  });

  it('approved: sends the governed write with env credential', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => true,
    });
    const result = (await matimo.execute('shopify_cancel_order', {
      shop_domain: 'my-store.myshopify.com',
      order_id: 987654321,
      reason: 'customer',
    })) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(mockedAxios.request).toHaveBeenCalledTimes(1);
    const callArg = mockedAxios.request.mock.calls[0][0] as Record<string, unknown>;
    expect(callArg.method).toBe('POST');
    expect(callArg.url).toBe(
      'https://my-store.myshopify.com/admin/api/2026-07/orders/987654321/cancel.json'
    );
    const headers = callArg.headers as Record<string, unknown>;
    expect(headers['X-Shopify-Access-Token']).toBe('test-token');
    expect(callArg.data).toMatchObject({ reason: 'customer' });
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
      matimo.execute('shopify_cancel_order', {
        shop_domain: 'my-store.myshopify.com',
        order_id: 987654321,
        reason: 'customer',
      })
    ).rejects.toThrow(/rejected by approval handler/);
    expect(mockedAxios.request).not.toHaveBeenCalled();
    await matimo.close();
  });

  it('blocked: injected host is rejected before approval, no HTTP call, no credential sent', async () => {
    (mockedAxios.request as jest.Mock).mockClear();
    let approvalAsked = false;
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => {
        approvalAsked = true;
        return true;
      },
    });
    await expect(
      matimo.execute('shopify_cancel_order', {
        shop_domain: 'attacker.example',
        order_id: 987654321,
        reason: 'customer',
      })
    ).rejects.toThrow(/does not match the required pattern/);
    expect(approvalAsked).toBe(false);
    expect(mockedAxios.request).not.toHaveBeenCalled();
    await matimo.close();
  });
});
