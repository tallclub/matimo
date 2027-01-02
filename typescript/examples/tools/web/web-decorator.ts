import assert from 'node:assert';
import { MatimoInstance, setGlobalMatimoInstance, tool } from '@matimo/core';

/**
 * Example: Web tool using @tool decorator pattern
 * Demonstrates class-based HTTP requests with automatic decoration.
 *
 * The decorator maps positional arguments to the tool's parameters in
 * definition order. For the web tool that order is:
 * url, method, headers, body, timeout, followRedirects, parseJson,
 * maxSize. Method signatures below follow that order; putting `body`
 * second would send it as the HTTP method.
 *
 * The web tool is medium risk, so secure mode holds every call for
 * approval. The approver is scripted (approve, logged) so the example
 * runs non-interactively. Needs network access, no credentials
 * (JSONPlaceholder rather than the unauthenticated GitHub API, which
 * is rate limited per IP). Any failure exits nonzero.
 */
// Some proxied networks make public hosts look internal to Matimo's
// SSRF guard; the documented escape hatch is only needed there, not on
// a normal network.
if (process.env.https_proxy || process.env.HTTPS_PROXY) {
  process.env.MATIMO_ALLOW_PRIVATE_DNS ??= 'true';
}

class WebClient {
  @tool('web')
  async fetchUrl(url: string, method?: string): Promise<unknown> {
    // Decorator automatically intercepts and executes via Matimo
    return undefined;
  }

  @tool('web')
  async postData(
    url: string,
    method: string,
    headers?: Record<string, string>,
    body?: string,
    timeout?: number
  ): Promise<unknown> {
    // Decorator automatically intercepts and executes via Matimo
    return undefined;
  }
}

async function decoratorExample() {
  // Set up decorator support with autoDiscover
  const matimo = await MatimoInstance.init({
    autoDiscover: true,
    onApproval: async (req) => {
      console.info(`[approver] approval asked: ${req.toolName} -> APPROVE (scripted)`);
      return true;
    },
  });
  setGlobalMatimoInstance(matimo);

  console.info('=== Web Tool - Decorator Pattern ===\n');

  const client = new WebClient();

  try {
    // Example 1: Fetch through decorated method
    console.info('1. Fetching content via decorator\n');
    const result1 = (await client.fetchUrl(
      'https://jsonplaceholder.typicode.com/todos/1',
      'GET'
    )) as any;
    assert.equal(result1.success, true, `web GET failed: ${result1.error ?? result1.statusCode}`);
    assert.equal(result1.statusCode, 200);
    console.info('Status:', result1.statusCode);
    console.info('Size:', result1.size);
    console.info('---\n');

    // Example 2: POST through decorated method
    console.info('2. Posting data via decorator\n');
    const result2 = (await client.postData(
      'https://jsonplaceholder.typicode.com/todos',
      'POST',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ title: 'data', completed: false, userId: 1 }),
      60000
    )) as any;
    assert.equal(result2.success, true, `web POST failed: ${result2.error ?? result2.statusCode}`);
    assert.equal(result2.statusCode, 201);
    const postContent =
      typeof result2.content === 'string' ? result2.content : JSON.stringify(result2.content);
    assert.ok(postContent.includes('data'), 'POST echo must contain the sent body');
    console.info('Status:', result2.statusCode);
    console.info('---\n');
  } finally {
    await matimo.close();
  }
}

decoratorExample().catch((error: unknown) => {
  console.error('Error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
