/**
 * Bruno Collection Verification (TypeScript)
 * Demonstrates actual collection creation and file verification.
 *
 * Run from typescript/ after pnpm install && pnpm build:
 *   npx tsx examples/tools/bruno/bruno-verify-collections.ts
 *
 * Requires the Bruno CLI (`bru`) on PATH for the run steps:
 *   npm install -g @usebruno/cli
 * Without it this exits nonzero with that message instead of
 * reporting a hollow success. The collection is created in a temp
 * directory. Bruno write tools are medium/high risk, so secure mode
 * holds them for approval; the approver is scripted (approve, logged)
 * so the example runs non-interactively. Requests hit the public
 * JSONPlaceholder API, no credentials needed.
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { MatimoInstance } from '@matimo/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function requireBruCli(): void {
  try {
    execFileSync('bru', ['--version'], { encoding: 'utf-8', stdio: 'pipe' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        "Bruno CLI ('bru') is not installed or not in PATH. " +
          'Install it with: npm install -g @usebruno/cli'
      );
    }
    throw err;
  }
}

async function main() {
  console.log('Bruno Collection Creation Verification\n');
  requireBruCli();

  // Resolve the Bruno tools relative to this file, not the caller's cwd:
  // examples/tools/bruno -> typescript/packages/bruno/tools.
  const brunoToolsDir = path.resolve(__dirname, '../../../packages/bruno/tools');
  assert.ok(
    fs.existsSync(path.join(brunoToolsDir, 'bruno_create_collection', 'definition.yaml')),
    `Bruno tools not found at ${brunoToolsDir}`
  );

  const matimo = await MatimoInstance.init({
    toolPaths: [brunoToolsDir],
    onApproval: async (req) => {
      console.log(`[approver] approval asked: ${req.toolName} -> APPROVE (scripted)`);
      return true;
    },
  });
  const collectionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-bruno-verify-'));
  const collectionPath = path.join(collectionsDir, 'test-api');

  try {
    // ===== Step 1: Create Collection =====
    console.log('Step 1: Creating collection...');
    const createResult = (await matimo.execute('bruno_create_collection', {
      collection_path: collectionPath,
      collection_name: 'Test API Collection',
    })) as any;
    assert.equal(createResult.success, true, createResult.message);
    console.log(`${createResult.message}\n`);

    assert.ok(fs.existsSync(collectionPath), 'collection directory must be created');
    console.log(`Collection directory created at: ${collectionPath}`);
    console.log(`   Files/Dirs: ${fs.readdirSync(collectionPath).join(', ')}\n`);

    // ===== Step 2: Add Requests =====
    console.log('Step 2: Adding 4 HTTP requests...');

    const requests = [
      {
        request_name: 'list-todos',
        method: 'GET',
        url: 'https://jsonplaceholder.typicode.com/todos?_limit=5',
        headers: { Accept: 'application/json' },
        tests: `test("Status 200", function() { expect(res.getStatus()).to.equal(200); });`,
      },
      {
        request_name: 'create-todo',
        method: 'POST',
        url: 'https://jsonplaceholder.typicode.com/todos',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Test', userId: 1 }),
        tests: `test("Created", function() { expect(res.getStatus()).to.equal(201); });`,
      },
      {
        request_name: 'update-todo',
        method: 'PUT',
        url: 'https://jsonplaceholder.typicode.com/todos/1',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Updated' }),
        tests: `test("Updated", function() { expect(res.getStatus()).to.equal(200); });`,
      },
      {
        request_name: 'delete-todo',
        method: 'DELETE',
        url: 'https://jsonplaceholder.typicode.com/todos/1',
        tests: `test("Deleted", function() { expect(res.getStatus()).to.equal(200); });`,
      },
    ];
    for (const request of requests) {
      const result = (await matimo.execute('bruno_add_request', {
        collection_path: collectionPath,
        ...request,
      })) as any;
      assert.equal(result.success, true, result.message);
      console.log(`   ${result.message}`);
    }
    console.log();

    // Verify files created
    console.log('Verifying .bru files created:');
    const requestsDir = path.join(collectionPath, 'requests');
    assert.ok(fs.existsSync(requestsDir), 'requests directory must exist');
    const bruFiles = fs.readdirSync(requestsDir).filter((f) => f.endsWith('.bru'));
    assert.equal(bruFiles.length, 4, `expected 4 .bru files, found ${bruFiles.length}`);
    for (const file of bruFiles) {
      const size = fs.statSync(path.join(requestsDir, file)).size;
      console.log(`   - ${file} (${size} bytes)`);
    }
    console.log();

    // ===== Step 3: Get Collection Info =====
    console.log('Step 3: Inspecting collection...');
    const infoResult = (await matimo.execute('bruno_get_collection_info', {
      collection_path: collectionPath,
    })) as any;
    assert.equal(infoResult.collection.requests.length, 4);
    console.log(`   Collection: ${infoResult.collection.name}`);
    console.log(`   Requests: ${infoResult.collection.requests.length}`);
    infoResult.collection.requests.forEach((req: any) => {
      console.log(`      ${req.name} [${req.method}]`);
    });
    console.log();

    // ===== Step 4: Run Collection =====
    console.log('Step 4: Running collection...');
    const runResult = (await matimo.execute('bruno_run_collection', {
      collection_path: collectionPath,
      bail_on_failure: false,
    })) as any;
    assert.ok(runResult.summary, `run result missing summary: ${JSON.stringify(runResult)}`);
    console.log(`   Success: ${runResult.success}`);
    console.log(`   Total: ${runResult.summary.total_requests}`);
    console.log(`   Passed: ${runResult.summary.passed}`);
    console.log(`   Failed: ${runResult.summary.failed}`);
    assert.equal(runResult.summary.total_requests, 4);
    assert.equal(runResult.summary.failed, 0);
    assert.equal(runResult.success, true);

    if (runResult.results) {
      console.log('   Results:');
      runResult.results.forEach((result: any) => {
        console.log(`      ${result.success ? 'pass' : 'FAIL'} ${result.name} (${result.status})`);
      });
    }
    console.log();

    // ===== Step 5: Run Single Request =====
    console.log('Step 5: Running single request...');
    const singleResult = (await matimo.execute('bruno_run_request', {
      collection_path: collectionPath,
      request_name: 'list-todos',
    })) as any;
    console.log(`   Request: ${singleResult.request}`);
    console.log(`   Success: ${singleResult.success}`);
    console.log(`   Status: ${singleResult.status}\n`);
    assert.equal(singleResult.success, true, JSON.stringify(singleResult));

    console.log('VERIFICATION COMPLETE');
    console.log(`   Collection: ${collectionPath} (temp directory, safe to delete)`);
    console.log('   4 requests added, inspected, run as a collection and singly.');
  } finally {
    await matimo.close();
  }
}

main().catch((error: unknown) => {
  console.error('Error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
