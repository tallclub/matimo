import { getGlobalMatimoLogger } from '@matimo/core/runtime';
import { execFileSync } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import * as path from 'path';
import { checkBruVersion } from '../bru-utils.js';

const logger = getGlobalMatimoLogger();

/**
 * Count generated request files recursively. The 'bru' format writes
 * .bru requests alongside collection.bru/folder.bru/environment files;
 * the 'opencollection' format (bru 4 default) writes .yml requests
 * whose info block declares `type: http`, alongside folder and
 * environment YAML. Neither kind of scaffolding is a request.
 */
async function countRequestFilesRecursively(dir: string): Promise<number> {
  let count = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    try {
      const stat = await fs.stat(fullPath);
      if (stat.isDirectory()) {
        if (entry !== 'node_modules' && entry !== 'environments') {
          count += await countRequestFilesRecursively(fullPath);
        }
      } else if (entry.endsWith('.bru')) {
        if (entry !== 'collection.bru' && entry !== 'folder.bru') count++;
      } else if (entry.endsWith('.yml') || entry.endsWith('.yaml')) {
        const content = await fs.readFile(fullPath, 'utf-8');
        if (/^\s*type:\s*http\s*$/m.test(content)) count++;
      }
    } catch {
      // skip
    }
  }
  return count;
}

export default async function execute(params: Record<string, unknown>): Promise<unknown> {
  const specSource = params.spec_source as string;
  const outputDirectory = params.output_directory as string;

  if (!specSource || !outputDirectory) {
    return {
      success: false,
      collection_path: '',
      collection_name: '',
      requests_created: 0,
      message: 'spec_source and output_directory parameters are required',
      errors: ['spec_source and output_directory parameters are required'],
    };
  }

  checkBruVersion();

  const collectionName = (params.collection_name as string) || 'Imported Collection';
  const absoluteOutput = path.resolve(outputDirectory);

  try {
    logger.info(`Importing OpenAPI from: ${specSource} to ${absoluteOutput}`);

    const args: string[] = [
      'import', 'openapi',
      '--source', specSource,
      '--output', absoluteOutput,
      '--collection-name', collectionName,
    ];

    // The definition declares collection_format with default 'bru', but
    // bru 4 defaults to 'opencollection' when the flag is absent, so the
    // format must be passed explicitly or callers get YAML collections
    // (and a requests_created count of 0) when they asked for .bru.
    const collectionFormat =
      params.collection_format === 'opencollection' ? 'opencollection' : 'bru';
    args.push('--collection-format', collectionFormat);
    if (params.group_by) args.push('--group-by', params.group_by as string);
    if (params.insecure === true) args.push('--insecure');

    logger.debug(`Executing: bru ${args.join(' ')}`);

    execFileSync('bru', args, { encoding: 'utf-8', stdio: 'pipe' });

    logger.info('OpenAPI import completed');

    // bru creates the collection in a subdirectory named after it.
    const nestedOutput = path.join(absoluteOutput, collectionName);
    const collectionPath = existsSync(nestedOutput) ? nestedOutput : absoluteOutput;

    let requestsCreated = 0;
    try {
      requestsCreated = await countRequestFilesRecursively(collectionPath);
    } catch {
      // best-effort count
    }

    return {
      success: true,
      collection_path: collectionPath,
      collection_name: collectionName,
      requests_created: requestsCreated,
      message: `Collection "${collectionName}" imported from OpenAPI spec`,
      errors: [],
    };
  } catch (error) {
    logger.error(
      `OpenAPI import failed: ${error instanceof Error ? error.message : String(error)}`
    );
    return {
      success: false,
      collection_path: absoluteOutput,
      collection_name: collectionName,
      requests_created: 0,
      message: 'Import failed',
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
}
