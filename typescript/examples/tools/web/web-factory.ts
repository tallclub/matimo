import assert from 'node:assert';
import { MatimoInstance } from '@matimo/core';

/**
 * Example: Web tool using factory pattern
 * Demonstrates making HTTP requests and fetching web content.
 *
 * The web tool is medium risk, so secure mode holds every call for
 * approval. The approver below is scripted (approve, logged) so the
 * example runs non-interactively; in production this callback is your
 * Slack / dashboard / CLI prompt. Needs network access to the public
 * endpoints below, no credentials (JSONPlaceholder rather than the
 * unauthenticated GitHub API, which is rate limited per IP). Any
 * failure exits nonzero.
 */
// Some proxied networks make public hosts look internal to Matimo's
// SSRF guard; the documented escape hatch is only needed there, not on
// a normal network.
if (process.env.https_proxy || process.env.HTTPS_PROXY) {
  process.env.MATIMO_ALLOW_PRIVATE_DNS ??= 'true';
}

async function webExample() {
  // Initialize Matimo with autoDiscover to find all tools (core + providers)
  const matimo = await MatimoInstance.init({
    autoDiscover: true,
    onApproval: async (req) => {
      console.info(`[approver] approval asked: ${req.toolName} -> APPROVE (scripted)`);
      return true;
    },
  });

  console.info('=== Web Tool - Factory Pattern ===\n');

  try {
    // Example 1: Fetch a JSON API
    console.info('1. Fetching JSONPlaceholder API (public endpoint)\n');
    const todo = (await matimo.execute('web', {
      url: 'https://jsonplaceholder.typicode.com/todos/1',
    })) as any;
    assert.equal(todo.success, true, `web GET failed: ${todo.error ?? todo.statusCode}`);
    assert.equal(todo.statusCode, 200);

    console.info('Status Code:', todo.statusCode);
    console.info('Content size:', todo.size);
    // Content is already parsed as an object
    const todoData =
      typeof todo.content === 'string' ? JSON.parse(todo.content) : todo.content;
    console.info('Todo:', todoData.title);
    assert.equal(todoData.id, 1);
    assert.ok(typeof todoData.title === 'string' && todoData.title.length > 0);
    console.info('---\n');

    // Example 2: Fetch HTML content
    console.info('2. Fetching HTML content\n');
    const html = (await matimo.execute('web', {
      url: 'https://www.example.com',
      timeout: 15000,
    })) as any;
    assert.equal(html.success, true, `web GET failed: ${html.error ?? html.statusCode}`);
    assert.equal(html.statusCode, 200);

    console.info('Status Code:', html.statusCode);
    console.info('Content type:', html.contentType);
    console.info('Content size:', html.size);
    const htmlContent =
      typeof html.content === 'string' ? html.content : JSON.stringify(html.content);
    assert.ok(htmlContent.length > 0, 'HTML content must not be empty');
    console.info('Content preview:');
    console.info(htmlContent.substring(0, 200));
    console.info('---\n');

    // Example 3: POST request
    console.info('3. POST request (echo service)\n');
    const post = (await matimo.execute('web', {
      url: 'https://jsonplaceholder.typicode.com/todos',
      method: 'POST',
      body: JSON.stringify({ title: 'Hello from Matimo', completed: false, userId: 1 }),
      headers: { 'Content-Type': 'application/json' },
      timeout: 60000,
    })) as any;
    assert.equal(post.success, true, `web POST failed: ${post.error ?? post.statusCode}`);
    assert.equal(post.statusCode, 201);

    console.info('Status Code:', post.statusCode);
    const postContent =
      typeof post.content === 'string' ? post.content : JSON.stringify(post.content);
    assert.ok(
      postContent.includes('Hello from Matimo'),
      'POST echo must contain the sent message'
    );
    console.info('Response:', postContent.substring(0, 200));
    console.info('---\n');
  } finally {
    await matimo.close();
  }
}

webExample().catch((error: unknown) => {
  console.error(
    'Error fetching web content:',
    error instanceof Error ? error.message : error
  );
  process.exit(1);
});
