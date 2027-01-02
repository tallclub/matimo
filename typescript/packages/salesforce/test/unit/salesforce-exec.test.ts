/**
 * salesforce_update_opportunity execution: approved call reaches the (mocked) HTTP layer
 * with the right method, URL, credential header and body; a denied call
 * never reaches it. No real network, no real credentials.
 */
import axios from 'axios';
jest.mock('axios');

import * as path from 'path';
import { MatimoInstance } from '../../../core/src/matimo-instance';

describe('salesforce_update_opportunity execution', () => {
  const mockedAxios = axios as jest.Mocked<typeof axios>;
  const toolsPath = path.join(__dirname, '../../tools');

  beforeAll(() => {
    process.env.MATIMO_SALESFORCE_ACCESS_TOKEN = 'test-token';
    mockedAxios.request = jest.fn().mockResolvedValue({
      status: 200,
      data: { id: 'ok_1' },
      headers: {},
    });
  });

  afterAll(() => {
    delete process.env.MATIMO_SALESFORCE_ACCESS_TOKEN;
    jest.resetAllMocks();
  });

  it('approved: sends the governed write with env credential', async () => {
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => true,
    });
    const result = (await matimo.execute('salesforce_update_opportunity', {
      instance: 'acme.my',
      opportunity_id: '006xx',
      stage_name: 'Closed Won',
      amount: 5000,
    })) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(mockedAxios.request).toHaveBeenCalledTimes(1);
    const callArg = mockedAxios.request.mock.calls[0][0] as Record<string, unknown>;
    expect(callArg.method).toBe('PATCH');
    expect(callArg.url).toBe(
      'https://acme.my.salesforce.com/services/data/v60.0/sobjects/Opportunity/006xx'
    );
    const headers = callArg.headers as Record<string, unknown>;
    expect(headers['Authorization']).toBe('Bearer test-token');
    expect(callArg.data).toMatchObject({ StageName: 'Closed Won', Amount: 5000 });
    await matimo.close();
  });

  it('create_record sends fields_json as the JSON object, not a quoted string', async () => {
    (mockedAxios.request as jest.Mock).mockClear();
    const matimo = await MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: async () => true,
    });
    const result = (await matimo.execute('salesforce_create_record', {
      instance: 'acme.my',
      object_type: 'Account',
      fields_json: '{"Name": "Acme Corp", "AnnualRevenue": 1000}',
    })) as Record<string, unknown>;
    expect(result.success).toBe(true);
    const callArg = mockedAxios.request.mock.calls[0][0] as Record<string, unknown>;
    expect(callArg.method).toBe('POST');
    expect(callArg.url).toBe('https://acme.my.salesforce.com/services/data/v60.0/sobjects/Account');
    expect(callArg.data).toBe('{"Name": "Acme Corp", "AnnualRevenue": 1000}');
    expect(JSON.parse(callArg.data as string)).toEqual({
      Name: 'Acme Corp',
      AnnualRevenue: 1000,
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
      matimo.execute('salesforce_update_opportunity', {
        instance: 'acme.my',
        opportunity_id: '006xx',
        stage_name: 'Closed Won',
        amount: 5000,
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
      matimo.execute('salesforce_update_opportunity', {
        instance: 'attacker.example/?x=',
        opportunity_id: '006xx',
        stage_name: 'Closed Won',
        amount: 5000,
      })
    ).rejects.toThrow(/does not match the required pattern/);
    expect(approvalAsked).toBe(false);
    expect(mockedAxios.request).not.toHaveBeenCalled();
    await matimo.close();
  });
});

describe('salesforce instance and empty updates', () => {
  const toolsPath = path.join(__dirname, '../../tools');
  const mockedAxios = axios as jest.Mocked<typeof axios>;

  beforeAll(() => {
    process.env.MATIMO_SALESFORCE_ACCESS_TOKEN = 'test-token';
  });
  afterAll(() => {
    delete process.env.MATIMO_SALESFORCE_ACCESS_TOKEN;
  });
  beforeEach(() => {
    mockedAxios.request = jest.fn().mockResolvedValue({ status: 204, data: '', headers: {} });
  });

  const init = (approve: jest.Mock) =>
    MatimoInstance.init({
      toolPaths: [toolsPath],
      trustedPaths: [toolsPath],
      logLevel: 'silent',
      onApproval: approve,
    });

  it.each(['acme.my', 'acme--uat.sandbox.my', 'acme-dev-ed.develop.my', 'na123'])(
    'accepts the host %s',
    async (instance) => {
      const matimo = await init(jest.fn().mockResolvedValue(true));
      await matimo.execute('salesforce_delete_record', {
        instance,
        object_type: 'Account',
        record_id: '001',
      });
      const call = mockedAxios.request.mock.calls[0][0] as { url: string };
      expect(call.url.startsWith(`https://${instance}.salesforce.com/`)).toBe(true);
      await matimo.close();
    }
  );

  it.each(['acme.evil', 'evil.com', 'acme.my.evil', 'acme.my/x'])(
    'refuses the host %s',
    async (instance) => {
      const matimo = await init(jest.fn().mockResolvedValue(true));
      await expect(
        matimo.execute('salesforce_delete_record', {
          instance,
          object_type: 'Account',
          record_id: '001',
        })
      ).rejects.toThrow(/pattern/);
      expect(mockedAxios.request).not.toHaveBeenCalled();
      await matimo.close();
    }
  );

  it('rejects an update with nothing to change before asking anyone', async () => {
    const approve = jest.fn().mockResolvedValue(true);
    const matimo = await init(approve);
    await expect(
      matimo.execute('salesforce_update_opportunity', { instance: 'acme.my', opportunity_id: '006' })
    ).rejects.toThrow(/at least one of stage_name, amount, close_date is required/);
    expect(approve).not.toHaveBeenCalled();
    expect(mockedAxios.request).not.toHaveBeenCalled();
    await matimo.close();
  });
});
