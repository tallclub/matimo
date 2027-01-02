/**
 * Integration test suite for Slack tools
 * Tests end-to-end execution using MatimoInstance (production-grade)
 */

import { MatimoInstance } from '../../../core/src/matimo-instance';
import path from 'path';

describe('Slack Tools Integration', () => {
  let matimo: MatimoInstance;
  const toolsPath = path.join(__dirname, '../../tools');
  // The provider ships both legacy dash-separated and underscore-separated names.
  // Keep this list independent of the loader so missing definitions cannot go unnoticed.
  const expectedToolNames = [
    'slack-get-user',
    'slack-list-channels',
    'slack-send-message',
    'slack_add_reaction',
    'slack_create_channel',
    'slack_get_channel_history',
    'slack_get_reactions',
    'slack_get_thread_replies',
    'slack_get_user_info',
    'slack_join_channel',
    'slack_reply_to_message',
    'slack_search_messages',
    'slack_send_channel_message',
    'slack_send_dm',
    'slack_set_channel_topic',
    'slack_upload_file',
  ];

  beforeEach(async () => {
    // Mock environment variable
    process.env.SLACK_BOT_TOKEN = 'xoxb-test-token';

    // Initialize MatimoInstance which will load all tools
    matimo = await MatimoInstance.init(toolsPath);
  });

  afterEach(() => {
    delete process.env.SLACK_BOT_TOKEN;
  });

  describe('Tool Loading & Availability', () => {
    it('should load every Slack tool via MatimoInstance', () => {
      expect(
        matimo
          .listTools()
          .map((tool) => tool.name)
          .sort()
      ).toEqual([...expectedToolNames].sort());
    });

    it.each(expectedToolNames)('should have correct metadata for %s', (name) => {
      const tool = matimo.getTool(name);
      expect(tool).toBeDefined();
      expect(tool?.description).toEqual(expect.stringMatching(/\S/));
    });
  });

  describe('Authentication', () => {
    it.each(expectedToolNames)('should use api_key authentication for %s', (name) => {
      expect(matimo.getTool(name)?.authentication).toEqual(
        expect.objectContaining({
          type: 'api_key',
          location: 'header',
          name: 'Authorization',
        })
      );
    });
  });
});
