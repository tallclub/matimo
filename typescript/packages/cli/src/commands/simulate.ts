/**
 * `matimo simulate` — replay recorded tool calls against a candidate policy.
 *
 *   matimo simulate --calls calls.jsonl [--policy policy.yaml]
 *                   [--tools tools.json] [--json] [--fail-on-change]
 *                   [--scan-all-params]
 *
 * The calls file is recorded calls (JSON array / {"calls": [...]} / JSONL)
 * or an audit log (JsonlFileSink lines or bare events); audit logs need
 * --tools because events carry no tool definitions. Nothing is executed:
 * the report says what the candidate policy would have done per call
 * (would_allow / would_require_approval / would_block) and where that
 * differs from the recorded decision.
 *
 * Exit codes: 0 = simulated (and, with --fail-on-change, nothing changed),
 * 1 = usage / file / parse error, 2 = --fail-on-change and at least one
 * call would be decided differently.
 */

import * as fs from 'fs';

export interface SimulateArgs {
  calls?: string;
  policy?: string;
  tools?: string;
  json: boolean;
  failOnChange: boolean;
  scanAllParams: boolean;
  help: boolean;
}

export const SIMULATE_USAGE = `Usage: matimo simulate --calls <file> [options]

Replay recorded tool calls against a candidate policy. Nothing is executed.

Options:
  --calls <file>       Recorded calls (JSON/JSONL) or audit log (JSONL) [required]
  --policy <file>      Candidate policy.yaml (default: built-in defaults)
  --tools <file>       Tool definitions JSON (array, or name -> definition map)
  --json               Print the report as JSON
  --fail-on-change     Exit 2 when any call would be decided differently
  --scan-all-params    Scan every string param for destructive keywords
  --help               Show this help`;

const VALUE_FLAGS: Record<string, 'calls' | 'policy' | 'tools'> = {
  '--calls': 'calls',
  '--policy': 'policy',
  '--tools': 'tools',
};

/** Parse `matimo simulate` arguments. Throws Error on bad usage. */
export function parseSimulateArgs(args: string[]): SimulateArgs {
  const parsed: SimulateArgs = {
    json: false,
    failOnChange: false,
    scanAllParams: false,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--fail-on-change') {
      parsed.failOnChange = true;
    } else if (arg === '--scan-all-params') {
      parsed.scanAllParams = true;
    } else if (arg in VALUE_FLAGS) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      parsed[VALUE_FLAGS[arg]] = value;
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!parsed.help && !parsed.calls) {
    throw new Error('Missing required --calls <file>');
  }
  return parsed;
}

interface CoreSimulator {
  parseRecordedCalls(text: string): unknown[];
  parseToolDefinitions(text: string): unknown[];
  parsePolicyFile(filePath: string): unknown;
  simulatePolicy(
    calls: unknown[],
    options: Record<string, unknown>
  ): {
    summary: { changed: number };
  };
  serializeSimulationReport(report: unknown): unknown;
  formatSimulationReport(report: unknown): string;
}

async function loadCore(): Promise<CoreSimulator> {
  // Dynamic import works in both ESM (built CLI) and CJS (ts-jest transform),
  // matching the other commands.
  return (await import('@matimo/core')) as unknown as CoreSimulator;
}

function readFile(filePath: string, label: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${label} file "${filePath}": ${(err as Error).message}`);
  }
}

/** Run `matimo simulate`. Returns the process exit code. */
export async function simulateCommand(args: string[]): Promise<number> {
  let parsed: SimulateArgs;
  try {
    parsed = parseSimulateArgs(args);
  } catch (err) {
    console.error(`❌ ${(err as Error).message}\n\n${SIMULATE_USAGE}`);
    return 1;
  }
  if (parsed.help) {
    console.info(SIMULATE_USAGE);
    return 0;
  }
  try {
    const core = await loadCore();
    const calls = core.parseRecordedCalls(readFile(parsed.calls as string, 'calls'));
    const tools = parsed.tools
      ? core.parseToolDefinitions(readFile(parsed.tools, 'tools'))
      : undefined;
    const policy = parsed.policy ? core.parsePolicyFile(parsed.policy) : undefined;
    const report = core.simulatePolicy(calls, {
      policy,
      tools,
      scanAllParams: parsed.scanAllParams,
    });
    if (parsed.json) {
      console.info(JSON.stringify(core.serializeSimulationReport(report), null, 2));
    } else {
      console.info(core.formatSimulationReport(report));
    }
    return parsed.failOnChange && report.summary.changed > 0 ? 2 : 0;
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
