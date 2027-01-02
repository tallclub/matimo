/**
 * zendesk_add_ticket_comment execution: approved call reaches the (mocked) HTTP layer
 * with the right method, URL, credential header and body; a denied call
 * never reaches it. No real network, no real credentials.
 */
import axios from 'axios';
jest.mock('axios');

import * as path from 'path';
import { MatimoInstance } from '../../../core/src/matimo-instance';

describe('zendesk_add_ticket_comment execution', () => {
  const mockedAxios = axios as jest.Mocked<typeof axios>;
  const toolsPath = path.join(__dirname, '../../tools');

  beforeAll(() => {
    process.env.MATIMO_ZENDESK_ACCESS_TOKEN = 'test-token';
    mockedAxios.request = jest.fn().mockResolvedValue({
      status: 200,
      data: { id: 'ok_1' },
      headers: {},
    });
  });

  afterAll(() => {
    delete process.env.MATIMO_ZENDESK_ACCESS_TOKEN;
    jest.resetAllMocks();
  });

  it('approved: sends the governed write with env credential', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => true,
    });
    const result = (await matimo.execute('zendesk_add_ticket_comment', {
      subdomain: 'acme',
      ticket_id: 12345,
      comment_body: 'On its way',
      public: true,
    })) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(mockedAxios.request).toHaveBeenCalledTimes(1);
    const callArg = mockedAxios.request.mock.calls[0][0] as Record<string, unknown>;
    expect(callArg.method).toBe('PUT');
    expect(callArg.url).toBe('https://acme.zendesk.com/api/v2/tickets/12345.json');
    const headers = callArg.headers as Record<string, unknown>;
    expect(headers['Authorization']).toBe('Bearer test-token');
    expect(callArg.data).toMatchObject({
      ticket: { comment: { body: 'On its way', public: true } },
    });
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
      matimo.execute('zendesk_add_ticket_comment', {
        subdomain: 'acme',
        ticket_id: 12345,
        comment_body: 'On its way',
        public: true,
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
      matimo.execute('zendesk_add_ticket_comment', {
        subdomain: 'attacker.example/?x=',
        ticket_id: 12345,
        comment_body: 'x',
        public: true,
      })
    ).rejects.toThrow(/does not match the required pattern/);
    expect(approvalAsked).toBe(false);
    expect(mockedAxios.request).not.toHaveBeenCalled();
    await matimo.close();
  });
});
