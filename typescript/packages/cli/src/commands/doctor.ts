import * as fs from 'fs';
import * as path from 'path';

/**
 * doctor command — diagnose a Matimo project, not just the runtime.
 *
 * `matimo doctor [--root <dir>] [--policy <path>] [--tools <dir>]...
 *                [--audit-log <path>] [--strict] [--json]`
 *
 * Checks, in both SDKs at parity (mirrors matimo_cli/commands/doctor.py):
 *   runtime   Node/Python version, installed Matimo packages
 *   config    policy.yaml discovery, unknown keys, and policy gaps
 *             (legacy governance, command/function tools allowed, wildcard
 *             domains/credentials, DELETE allowed, HITL threshold too high…)
 *   tools     every project tool definition: schema, duplicate names,
 *             missing risk, missing credential env vars, and approval gaps
 *             (medium+ writes that would run unasked)
 *   reviewer  whether a human reviewer is actually wired: onApproval/onHITL
 *             in source, MATIMO_AUTO_APPROVE / MATIMO_APPROVED_PATTERNS
 *             bypasses, MATIMO_APPROVAL_SECRET
 *   audit     audit log chain verification and chain-head anchor presence
 *             (an unanchored log can be tail-truncated undetectably)
 *
 * Exit code 1 when any check errors, or (with --strict) warns. --json emits
 * the structured report for CI.
 */

export type DoctorSeverity = 'pass' | 'info' | 'warn' | 'error';

export interface DoctorCheck {
  id: string;
  category: 'runtime' | 'config' | 'tools' | 'reviewer' | 'audit';
  severity: DoctorSeverity;
  message: string;
  hint?: string;
}

export interface DoctorOptions {
  root?: string;
  policyPath?: string;
  toolPaths?: string[];
  auditLogPath?: string;
  strict?: boolean;
  json?: boolean;
  env?: Record<string, string | undefined>;
}

export interface DoctorReport {
  ok: boolean;
  strict: boolean;
  root: string;
  errors: number;
  warnings: number;
  checks: DoctorCheck[];
}

export const DOCTOR_HELP = `matimo doctor — diagnose your Matimo setup

Usage: matimo doctor [options]

Options:
  --root <dir>        Project directory to inspect (default: current directory)
  --policy <path>     Policy YAML file (default: <root>/policy.yaml if present)
  --tools <dir>       Directory holding tool definitions (repeatable;
                      default: <root>/tools and <root>/matimo-tools if present)
  --audit-log <path>  Audit JSONL log to verify (default: common locations)
  --strict            Exit 1 on warnings as well as errors (for CI)
  --json              Print the structured report as JSON
  -h, --help          Show this help

Checks config/policy gaps, tool definitions, reviewer wiring
(onApproval/onHITL, auto-approve bypasses) and the audit log + anchor.`;

type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const RISK_LEVELS = Object.keys(RISK_RANK) as RiskLevel[];

interface ToolLike {
  name: string;
  risk?: string;
  requires_approval?: boolean;
  execution: { type: string; method?: string; url?: string };
}

interface CoreApi {
  validateToolDefinition: (tool: unknown) => ToolLike;
  classifyExecutionRisk: (tool: ToolLike) => RiskLevel;
  definitionRequiresApproval: (tool: ToolLike, mode?: 'secure' | 'legacy') => boolean;
  parsePolicyFile: (filePath: string) => Record<string, unknown>;
  verifyAuditLog: (filePath: string) => { valid: boolean; entries: number; reason?: string };
}

async function loadCore(): Promise<CoreApi | null> {
  try {
    // Dynamic import works in both ESM (built CLI) and CJS (ts-jest transform)
    return (await import('@matimo/core')) as unknown as CoreApi;
  } catch {
    return null;
  }
}

async function loadYaml(): Promise<{ loadAll: (raw: string) => unknown[] } | null> {
  try {
    return (await import('js-yaml')) as { loadAll: (raw: string) => unknown[] };
  } catch {
    return null;
  }
}

export function parseDoctorArgs(args: string[]): DoctorOptions & { help?: boolean } {
  const options: DoctorOptions & { help?: boolean } = { toolPaths: [] };
  const valueFlags: Record<string, 'root' | 'policyPath' | 'auditLogPath'> = {
    '--root': 'root',
    '--policy': 'policyPath',
    '--audit-log': 'auditLogPath',
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--tools' || arg in valueFlags) {
      const value = args[++i];
      if (!value) throw new Error(`matimo doctor: ${arg} needs a value\n\n${DOCTOR_HELP}`);
      if (arg === '--tools') options.toolPaths?.push(value);
      else options[valueFlags[arg]] = value;
    } else {
      throw new Error(`matimo doctor: unknown option ${arg}\n\n${DOCTOR_HELP}`);
    }
  }
  if (options.toolPaths?.length === 0) delete options.toolPaths;
  return options;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.venv',
  '__pycache__',
  'coverage',
]);

function walkFiles(root: string, maxDepth: number, accept: (file: string) => boolean): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          visit(full, depth + 1);
        }
      } else if (entry.isFile() && accept(full)) {
        found.push(full);
      }
    }
  };
  visit(root, 0);
  return found.sort();
}

function isAuthVar(name: string): boolean {
  const upper = name.toUpperCase();
  return ['TOKEN', 'SECRET', 'KEY', 'PASSWORD', 'CREDENTIAL', 'AUTH'].some((p) =>
    upper.includes(p)
  );
}

function globMatches(pattern: string, value: string): boolean {
  const regex = new RegExp(
    '^' +
      pattern
        .split('*')
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$'
  );
  return regex.test(value);
}

interface PolicyView {
  governanceMode: 'secure' | 'legacy';
  enableHITL: boolean;
  hitlThreshold: RiskLevel;
  allowedDomains?: string[];
  allowedCredentials?: string[];
  allowedHttpMethods: string[];
  allowCommandTools: boolean;
  allowFunctionTools: boolean;
}

const KNOWN_POLICY_KEYS = new Set([
  'allowedDomains',
  'allowed_domains',
  'allowedCredentials',
  'allowed_credentials',
  'allowedHttpMethods',
  'allowed_http_methods',
  'allowCommandTools',
  'allow_command_tools',
  'allowFunctionTools',
  'allow_function_tools',
  'protectedNamespaces',
  'protected_namespaces',
  'enableHITL',
  'enable_hitl',
  'quarantineRiskLevels',
  'quarantine_risk_levels',
  'hitlMinRiskLevel',
  'hitl_min_risk_level',
  'approvalTtlSeconds',
  'approval_ttl_seconds',
  'governanceMode',
  'governance_mode',
]);

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const root = path.resolve(options.root ?? process.cwd());
  const env = options.env ?? process.env;
  const checks: DoctorCheck[] = [];
  const add = (
    category: DoctorCheck['category'],
    id: string,
    severity: DoctorSeverity,
    message: string,
    hint?: string
  ): void => {
    checks.push({
      id,
      category,
      severity,
      message,
      ...(hint && severity !== 'pass' ? { hint } : {}),
    });
  };
  const resolveFromRoot = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(root, p));

  const core = await loadCore();
  const yaml = await loadYaml();

  // ─── runtime ─────────────────────────────────────────────────────────────
  const nodeVersion = process.versions.node;
  const [major, minor] = nodeVersion.split('.').map(Number);
  add(
    'runtime',
    'runtime.node',
    major > 22 || (major === 22 && minor >= 19) ? 'pass' : 'error',
    `Node.js v${nodeVersion}${major > 22 || (major === 22 && minor >= 19) ? '' : ' (22.19+ required)'}`,
    'Upgrade: https://nodejs.org'
  );
  if (!core) {
    add(
      'runtime',
      'runtime.core',
      'error',
      '@matimo/core could not be loaded',
      'Install it: pnpm add @matimo/core (or npm install @matimo/core)'
    );
  } else {
    add('runtime', 'runtime.core', 'pass', '@matimo/core loads');
  }
  const nodeModules = path.join(root, 'node_modules', '@matimo');
  if (fs.existsSync(nodeModules)) {
    const packages = fs.readdirSync(nodeModules).filter((d) => !d.startsWith('.'));
    add(
      'runtime',
      'runtime.packages',
      packages.length > 0 ? 'pass' : 'warn',
      packages.length > 0
        ? `@matimo/* packages installed: ${packages.sort().join(', ')}`
        : 'node_modules/@matimo is empty',
      'Run "matimo install slack" to add a provider'
    );
  } else {
    add(
      'runtime',
      'runtime.packages',
      'warn',
      'node_modules/@matimo not found under the project root',
      'Run pnpm install / npm install, or pass --root <project dir>'
    );
  }

  // ─── config / policy ─────────────────────────────────────────────────────
  const policy: PolicyView = {
    governanceMode: 'secure',
    enableHITL: false,
    hitlThreshold: 'medium',
    allowedHttpMethods: ['GET', 'POST'],
    allowCommandTools: false,
    allowFunctionTools: false,
  };
  const explicitPolicy = options.policyPath ? resolveFromRoot(options.policyPath) : undefined;
  const discoveredPolicy = ['policy.yaml', 'policy.yml']
    .map((name) => path.join(root, name))
    .find((p) => fs.existsSync(p));
  const policyPath = explicitPolicy ?? discoveredPolicy;

  if (!policyPath) {
    add(
      'config',
      'config.policy-missing',
      'warn',
      'No policy.yaml found — SDK defaults apply and are not pinned in version control',
      'Add policy.yaml (allowedDomains, allowedCredentials, enableHITL, …) and pass policyFile/policy_file to init()'
    );
  } else if (!fs.existsSync(policyPath)) {
    add('config', 'config.policy-missing', 'error', `Policy file not found: ${policyPath}`);
  } else if (!yaml) {
    add(
      'config',
      'config.policy-parse',
      'error',
      'js-yaml could not be loaded to read the policy file'
    );
  } else {
    let raw: Record<string, unknown> = {};
    let parsedOk = true;
    try {
      const documents = yaml.loadAll(fs.readFileSync(policyPath, 'utf8'));
      const doc = documents.length === 0 ? {} : documents[0];
      if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
        throw new Error('policy file is not a YAML mapping');
      }
      raw = doc as Record<string, unknown>;
    } catch (err) {
      parsedOk = false;
      add(
        'config',
        'config.policy-parse',
        'error',
        `Policy file ${path.basename(policyPath)} is invalid YAML: ${(err as Error).message.split('\n')[0]}`
      );
    }
    if (parsedOk) {
      add(
        'config',
        'config.policy-found',
        'pass',
        `Policy file: ${path.relative(root, policyPath) || policyPath}`
      );
      const unknownKeys = Object.keys(raw).filter((k) => !KNOWN_POLICY_KEYS.has(k));
      if (unknownKeys.length > 0) {
        add(
          'config',
          'config.policy-unknown-keys',
          'warn',
          `Unknown policy key(s) silently ignored by the SDK: ${unknownKeys.join(', ')}`,
          'Check for typos against the policy.yaml schema'
        );
      }
      let policyInvalidReported = false;
      if (core) {
        try {
          core.parsePolicyFile(policyPath);
        } catch (err) {
          policyInvalidReported = true;
          add(
            'config',
            'config.policy-invalid',
            'error',
            `Policy file fails SDK validation: ${(err as Error).message.split('\n').slice(0, 3).join(' ')}`
          );
        }
      }
      // Value checks for parity with the Python doctor, whose loader does
      // not enforce these (TS zod usually reports them first).
      if (!policyInvalidReported) {
        const invalidValues: string[] = [];
        const gov = raw.governanceMode ?? raw.governance_mode;
        if (gov !== undefined && gov !== 'secure' && gov !== 'legacy') {
          invalidValues.push(`governanceMode=${JSON.stringify(gov)}`);
        }
        const hitlValue = raw.hitlMinRiskLevel ?? raw.hitl_min_risk_level;
        if (hitlValue !== undefined && !RISK_LEVELS.includes(hitlValue as RiskLevel)) {
          invalidValues.push(`hitlMinRiskLevel=${JSON.stringify(hitlValue)}`);
        }
        const quarantineValue = raw.quarantineRiskLevels ?? raw.quarantine_risk_levels;
        if (Array.isArray(quarantineValue)) {
          for (const q of quarantineValue) {
            if (!RISK_LEVELS.includes(q as RiskLevel)) {
              invalidValues.push(`quarantineRiskLevels entry ${JSON.stringify(q)}`);
            }
          }
        }
        const methodsValue = raw.allowedHttpMethods ?? raw.allowed_http_methods;
        if (Array.isArray(methodsValue)) {
          const validMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
          for (const m of methodsValue) {
            if (!validMethods.includes(String(m).toUpperCase())) {
              invalidValues.push(`allowedHttpMethods entry ${JSON.stringify(m)}`);
            }
          }
        }
        if (invalidValues.length > 0) {
          add(
            'config',
            'config.policy-invalid',
            'error',
            `Policy file has invalid value(s): ${invalidValues.join(', ')}`
          );
        }
      }
      const get = (camel: string, snake: string): unknown => raw[camel] ?? raw[snake];
      const asStrings = (v: unknown): string[] | undefined =>
        Array.isArray(v) ? v.map(String) : undefined;

      policy.governanceMode =
        get('governanceMode', 'governance_mode') === 'legacy' ? 'legacy' : 'secure';
      if (policy.governanceMode === 'legacy') {
        add(
          'config',
          'config.governance-legacy',
          'warn',
          "governanceMode is 'legacy': DELETE/command tools do not ask for approval by default",
          "Remove governanceMode (secure is the default) or set it to 'secure'"
        );
      }
      policy.enableHITL = get('enableHITL', 'enable_hitl') === true;
      const quarantine = asStrings(get('quarantineRiskLevels', 'quarantine_risk_levels'))?.filter(
        (r): r is RiskLevel => RISK_LEVELS.includes(r as RiskLevel)
      );
      const hitlMin = get('hitlMinRiskLevel', 'hitl_min_risk_level');
      policy.hitlThreshold =
        typeof hitlMin === 'string' && RISK_LEVELS.includes(hitlMin as RiskLevel)
          ? (hitlMin as RiskLevel)
          : quarantine && quarantine.length > 0
            ? quarantine.reduce((a, b) => (RISK_RANK[a] <= RISK_RANK[b] ? a : b))
            : 'medium';
      if (quarantine !== undefined && quarantine.length === 0) {
        add(
          'config',
          'config.quarantine-empty',
          'warn',
          'quarantineRiskLevels is empty: agent-created tools are never quarantined for HITL review'
        );
      }
      if (policy.enableHITL && RISK_RANK[policy.hitlThreshold] > RISK_RANK.medium) {
        add(
          'config',
          'config.hitl-threshold-high',
          'warn',
          `HITL quarantine starts at '${policy.hitlThreshold}': medium-risk writes are not quarantined`,
          'Set hitlMinRiskLevel: medium (or lower) so write tools pause for a human'
        );
      }
      if (!policy.enableHITL) {
        add(
          'config',
          'config.hitl-disabled',
          'info',
          'enableHITL is off: no quarantine gate; per-call approval (onApproval) is the only human gate'
        );
      }
      policy.allowCommandTools = get('allowCommandTools', 'allow_command_tools') === true;
      policy.allowFunctionTools = get('allowFunctionTools', 'allow_function_tools') === true;
      if (policy.allowCommandTools) {
        add(
          'config',
          'config.allow-command-tools',
          'warn',
          'allowCommandTools is true: agent-created tools may run shell commands'
        );
      }
      if (policy.allowFunctionTools) {
        add(
          'config',
          'config.allow-function-tools',
          'warn',
          'allowFunctionTools is true: agent-created tools may run arbitrary code'
        );
      }
      policy.allowedDomains = asStrings(get('allowedDomains', 'allowed_domains'));
      if (policy.allowedDomains === undefined) {
        add(
          'config',
          'config.allowed-domains-unset',
          'info',
          'allowedDomains is not set: agent-created HTTP tools may target any public domain'
        );
      } else if (policy.allowedDomains.includes('*')) {
        add(
          'config',
          'config.allowed-domains-wildcard',
          'warn',
          "allowedDomains contains '*': the domain allowlist allows everything"
        );
      }
      policy.allowedCredentials = asStrings(get('allowedCredentials', 'allowed_credentials'));
      if (policy.allowedCredentials === undefined) {
        add(
          'config',
          'config.allowed-credentials-unset',
          'info',
          'allowedCredentials is not set: agent-created tools may reference any credential env var'
        );
      } else if (policy.allowedCredentials.includes('*')) {
        add(
          'config',
          'config.allowed-credentials-wildcard',
          'warn',
          "allowedCredentials contains '*': agent-created tools may reference any credential"
        );
      }
      const methods = asStrings(get('allowedHttpMethods', 'allowed_http_methods'));
      if (methods) policy.allowedHttpMethods = methods.map((m) => m.toUpperCase());
      if (policy.allowedHttpMethods.includes('DELETE')) {
        add(
          'config',
          'config.delete-allowed',
          'warn',
          'allowedHttpMethods includes DELETE: agent-created tools may delete remote resources'
        );
      }
      const namespaces = asStrings(get('protectedNamespaces', 'protected_namespaces'));
      if (namespaces !== undefined && !namespaces.includes('matimo_')) {
        add(
          'config',
          'config.protected-namespaces',
          'error',
          "protectedNamespaces does not include 'matimo_': agent-created tools could shadow built-in meta-tools"
        );
      }
      if (get('approvalTtlSeconds', 'approval_ttl_seconds') === undefined) {
        add(
          'config',
          'config.approval-ttl-unset',
          'info',
          'approvalTtlSeconds is not set: tool approvals never expire'
        );
      }
    }
  }

  // ─── tools ───────────────────────────────────────────────────────────────
  const toolDirs = (options.toolPaths ?? ['tools', 'matimo-tools'])
    .map(resolveFromRoot)
    .filter((dir) => options.toolPaths !== undefined || fs.existsSync(dir));
  const definitionFiles = toolDirs.flatMap((dir) =>
    fs.existsSync(dir) ? walkFiles(dir, 4, (f) => path.basename(f) === 'definition.yaml') : []
  );
  for (const dir of options.toolPaths ?? []) {
    if (!fs.existsSync(resolveFromRoot(dir))) {
      add('tools', 'tools.path-missing', 'error', `Tools directory not found: ${dir}`);
    }
  }

  const approvalTools: string[] = [];
  const seenNames = new Map<string, string>();
  let validTools = 0;
  if (definitionFiles.length === 0) {
    add(
      'tools',
      'tools.none-found',
      'info',
      'No project tool definitions found (tools/, matimo-tools/)',
      'Pass --tools <dir> if your definitions live elsewhere; installed provider tools are not scanned'
    );
  }
  for (const file of definitionFiles) {
    const rel = path.relative(root, file);
    const text = fs.readFileSync(file, 'utf8');
    let parsed: unknown;
    try {
      if (!yaml) throw new Error('js-yaml could not be loaded');
      const documents = yaml.loadAll(text);
      parsed = documents[0];
    } catch (err) {
      add(
        'tools',
        'tools.invalid-yaml',
        'error',
        `${rel}: invalid YAML — ${(err as Error).message.split('\n')[0]}`
      );
      continue;
    }
    let tool: ToolLike;
    try {
      if (!core) throw new Error('@matimo/core could not be loaded');
      tool = core.validateToolDefinition(parsed);
    } catch (err) {
      add(
        'tools',
        'tools.invalid-definition',
        'error',
        `${rel}: invalid tool definition — ${(err as Error).message.split('\n').slice(0, 3).join(' ')}`
      );
      continue;
    }
    validTools++;
    const rawTool = parsed as Record<string, unknown>;
    if (seenNames.has(tool.name)) {
      add(
        'tools',
        'tools.duplicate-name',
        'error',
        `Duplicate tool name '${tool.name}': ${seenNames.get(tool.name)} and ${rel}`
      );
    } else {
      seenNames.set(tool.name, rel);
    }
    if (tool.risk === undefined) {
      add(
        'tools',
        'tools.risk-missing',
        'warn',
        `${tool.name} (${rel}) declares no risk: classification falls back to execution type/method`,
        'Add an explicit risk: low|medium|high|critical to the YAML'
      );
    } else if (!RISK_LEVELS.includes(tool.risk as RiskLevel)) {
      add(
        'tools',
        'tools.risk-invalid',
        'error',
        `${tool.name} (${rel}) declares invalid risk '${tool.risk}'`
      );
    }
    const risk = core ? core.classifyExecutionRisk(tool) : 'high';
    const needsApproval = core
      ? core.definitionRequiresApproval(tool, policy.governanceMode)
      : false;
    if (needsApproval) approvalTools.push(tool.name);
    const hitlCovers = policy.enableHITL && RISK_RANK[risk] >= RISK_RANK[policy.hitlThreshold];
    if (RISK_RANK[risk] >= RISK_RANK.medium && !needsApproval && !hitlCovers) {
      const explicitOptOut = rawTool.requires_approval === false;
      add(
        'tools',
        explicitOptOut ? 'tools.approval-opt-out' : 'tools.approval-gap',
        RISK_RANK[risk] >= RISK_RANK.high ? 'error' : 'warn',
        explicitOptOut
          ? `${tool.name} is ${risk}-risk but sets requires_approval: false — it runs unasked`
          : `${tool.name} is ${risk}-risk and would run unasked: no requires_approval and HITL quarantine does not cover it`,
        'Set requires_approval: true, or enable HITL quarantine at or below this risk level'
      );
    }
    // Credential placeholders + env presence
    const placeholders = new Set<string>();
    for (const match of text.matchAll(/\{(\w+)\}/g)) placeholders.add(match[1]);
    for (const name of placeholders) {
      if (!isAuthVar(name)) continue;
      if (!env[name]) {
        add(
          'tools',
          'tools.missing-env',
          'error',
          `${tool.name} needs env var ${name}, which is not set`
        );
      }
      if (policy.allowedCredentials && !policy.allowedCredentials.includes(name)) {
        add(
          'tools',
          'tools.credential-not-allowed',
          'warn',
          `${tool.name} references credential ${name}, which is not in allowedCredentials`
        );
      }
    }
    if (tool.execution.type === 'http') {
      const method = (tool.execution.method ?? '').toUpperCase();
      if (method && !policy.allowedHttpMethods.includes(method)) {
        add(
          'tools',
          'tools.method-not-allowed',
          'warn',
          `${tool.name} uses ${method}, which is not in allowedHttpMethods (${policy.allowedHttpMethods.join(', ')}) — agent-created tools like this would be blocked at creation`
        );
      }
      if (policy.allowedDomains && tool.execution.url) {
        try {
          const host = new URL(tool.execution.url.replace(/\{\w+\}/g, 'x')).hostname;
          const allowed = policy.allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
          if (!allowed) {
            add(
              'tools',
              'tools.domain-not-allowed',
              'warn',
              `${tool.name} targets ${host}, which is not in allowedDomains`
            );
          }
        } catch {
          add(
            'tools',
            'tools.url-unparseable',
            'warn',
            `${tool.name} has an unparseable URL: ${tool.execution.url}`
          );
        }
      }
    }
    if (tool.execution.type === 'command' && !policy.allowCommandTools) {
      add(
        'tools',
        'tools.command-tool',
        'info',
        `${tool.name} is a command tool; allowCommandTools is false, so agent-created copies would be blocked (developer-authored tools still run behind approval)`
      );
    }
    if (tool.execution.type === 'function' && !policy.allowFunctionTools) {
      add(
        'tools',
        'tools.function-tool',
        'info',
        `${tool.name} is a function tool; allowFunctionTools is false, so agent-created copies would be blocked`
      );
    }
  }
  if (validTools > 0) {
    add(
      'tools',
      'tools.summary',
      'pass',
      `${validTools} tool definition(s) valid; ${approvalTools.length} require per-call approval`
    );
  }

  // ─── reviewer wiring ─────────────────────────────────────────────────────
  const sourceFiles = walkFiles(
    root,
    6,
    (f) =>
      /\.(ts|tsx|js|mjs|cjs|py)$/.test(f) &&
      !/(^|\/)(examples|tests?|docs)(\/|$)/.test(path.relative(root, f))
  ).slice(0, 500);
  let initFound = false;
  let onApprovalFound = false;
  let onHitlFound = false;
  let auditSinkFound = false;
  for (const file of sourceFiles) {
    let text: string;
    try {
      if (fs.statSync(file).size > 512 * 1024) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (/MatimoInstance\.init|Matimo\.init/.test(text)) initFound = true;
    if (/onApproval|on_approval|setApprovalCallback|set_approval_callback/.test(text)) {
      onApprovalFound = true;
    }
    if (/onHITL|on_hitl/.test(text)) onHitlFound = true;
    if (/auditSink|audit_sink|JsonlFileSink/.test(text)) auditSinkFound = true;
  }

  const autoApprove = (env.MATIMO_AUTO_APPROVE ?? '').toLowerCase() === 'true';
  if (autoApprove) {
    add(
      'reviewer',
      'reviewer.auto-approve',
      'warn',
      'MATIMO_AUTO_APPROVE=true: every approval request is granted without a human seeing it',
      'Use only in CI/tests; unset it wherever a human should decide'
    );
  }
  const patterns = (env.MATIMO_APPROVED_PATTERNS ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (patterns.includes('*')) {
    add(
      'reviewer',
      'reviewer.approved-patterns-wildcard',
      'error',
      "MATIMO_APPROVED_PATTERNS contains '*': every tool is pre-approved unseen"
    );
  } else if (patterns.length > 0) {
    const covered = approvalTools.filter((name) => patterns.some((p) => globMatches(p, name)));
    add(
      'reviewer',
      'reviewer.approved-patterns',
      covered.length > 0 ? 'warn' : 'info',
      covered.length > 0
        ? `MATIMO_APPROVED_PATTERNS pre-approves approval-required tool(s) unseen: ${covered.join(', ')}`
        : `MATIMO_APPROVED_PATTERNS set (${patterns.join(', ')}); no approval-required project tool matches`
    );
  }
  const patternsCoverAll =
    approvalTools.length > 0 &&
    approvalTools.every((name) => patterns.some((p) => globMatches(p, name)));

  if (approvalTools.length > 0 && !autoApprove && !patternsCoverAll) {
    if (onApprovalFound) {
      add(
        'reviewer',
        'reviewer.on-approval',
        'pass',
        `Reviewer wired: onApproval/on_approval found in source for ${approvalTools.length} approval-required tool(s)`
      );
    } else if (initFound) {
      add(
        'reviewer',
        'reviewer.on-approval-missing',
        'error',
        `${approvalTools.length} tool(s) require approval (${approvalTools.join(', ')}) but no onApproval/on_approval wiring was found in source — those calls will fail closed`,
        'Pass onApproval to MatimoInstance.init() (on_approval in Python), wired to a human'
      );
    } else {
      add(
        'reviewer',
        'reviewer.unverified',
        'warn',
        `${approvalTools.length} tool(s) require approval but no Matimo init() call was found under the root to verify reviewer wiring`,
        'Pass --root <app dir>, or confirm onApproval/on_approval is wired where init() runs'
      );
    }
  } else if (approvalTools.length === 0) {
    add(
      'reviewer',
      'reviewer.none-needed',
      'info',
      'No project tool requires per-call approval; reviewer wiring not checked against tools'
    );
  }
  if (policy.enableHITL) {
    if (onHitlFound) {
      add(
        'reviewer',
        'reviewer.on-hitl',
        'pass',
        'HITL reviewer wired: onHITL/on_hitl found in source'
      );
    } else if (initFound) {
      add(
        'reviewer',
        'reviewer.on-hitl-missing',
        'error',
        'enableHITL is on but no onHITL/on_hitl wiring was found in source — quarantined tools will be rejected by default',
        'Pass onHITL to MatimoInstance.init() (on_hitl in Python), or turn enableHITL off'
      );
    } else {
      add(
        'reviewer',
        'reviewer.on-hitl-unverified',
        'warn',
        'enableHITL is on but no Matimo init() call was found under the root to verify onHITL/on_hitl wiring'
      );
    }
  }
  const approvalSecret = env.MATIMO_APPROVAL_SECRET;
  if (!approvalSecret) {
    add(
      'reviewer',
      'reviewer.approval-secret-missing',
      'warn',
      'MATIMO_APPROVAL_SECRET is not set: agent-created tool approvals use an ephemeral secret and do not survive restarts',
      'Set a stable MATIMO_APPROVAL_SECRET in the environment (never commit it)'
    );
  } else if (approvalSecret.length < 16) {
    add(
      'reviewer',
      'reviewer.approval-secret-short',
      'warn',
      'MATIMO_APPROVAL_SECRET is shorter than 16 characters'
    );
  } else {
    add('reviewer', 'reviewer.approval-secret', 'pass', 'MATIMO_APPROVAL_SECRET is set');
  }

  // ─── audit ───────────────────────────────────────────────────────────────
  const explicitAudit = options.auditLogPath ? resolveFromRoot(options.auditLogPath) : undefined;
  const discoveredAudit = ['matimo-audit.jsonl', 'logs/matimo-audit.jsonl', 'audit.jsonl']
    .map((p) => path.join(root, p))
    .find((p) => fs.existsSync(p));
  const auditPath = explicitAudit ?? discoveredAudit;
  if (!auditPath) {
    add(
      'audit',
      'audit.none-found',
      auditSinkFound ? 'info' : 'warn',
      auditSinkFound
        ? 'An audit sink is wired in source but no audit log file was found yet'
        : 'No audit log found and no auditSink/audit_sink wiring in source: governed calls leave no durable record',
      'Pass auditSink: new JsonlFileSink(path) to init() (audit_sink in Python), or --audit-log <path>'
    );
  } else if (!fs.existsSync(auditPath)) {
    add('audit', 'audit.missing', 'error', `Audit log not found: ${auditPath}`);
  } else if (!core) {
    add(
      'audit',
      'audit.unverifiable',
      'error',
      'Audit log found but @matimo/core could not be loaded to verify it'
    );
  } else {
    let result: { valid: boolean; entries: number; reason?: string };
    try {
      result = core.verifyAuditLog(auditPath);
    } catch (err) {
      // Anchor-aware verification throws on a malformed anchor file;
      // doctor reports it as an invalid log plus the specific anchor id.
      result = { valid: false, entries: 0, reason: (err as Error).message };
    }
    if (!result.valid) {
      add(
        'audit',
        'audit.invalid',
        'error',
        `Audit log ${path.relative(root, auditPath)} fails verification after ${result.entries} entries: ${result.reason ?? 'invalid chain'}`
      );
    } else {
      add(
        'audit',
        'audit.valid',
        'pass',
        `Audit log ${path.relative(root, auditPath)} verifies (${result.entries} entries)`
      );
    }
    {
      // Chain-head anchor: checked even when verification fails, because
      // anchor-aware verification reports truncation/mismatch/malformed
      // anchors as a generic invalid result and doctor's stable check ids
      // must still name the specific problem. written by JsonlFileSink as <log>.anchor.json.
      // Checked here directly so doctor also catches truncation on logs
      // verified by an SDK without anchor-aware verification.
      const anchorPath = `${auditPath}.anchor.json`;
      if (!fs.existsSync(anchorPath)) {
        add(
          'audit',
          'audit.unanchored',
          'warn',
          'Audit log has no chain-head anchor (<log>.anchor.json): deleting its last lines (tail truncation) would still verify',
          'Write the log with a current JsonlFileSink, which anchors every entry; sign anchors with MATIMO_AUDIT_ANCHOR_SECRET'
        );
      } else {
        try {
          const anchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8')) as {
            entries?: unknown;
            headHash?: unknown;
            signature?: unknown;
          };
          const lines = fs
            .readFileSync(auditPath, 'utf8')
            .split('\n')
            .filter((l) => l.trim());
          const lastHash = lines.length
            ? (JSON.parse(lines[lines.length - 1]) as { hash?: string }).hash
            : '0'.repeat(64);
          if (typeof anchor.entries !== 'number' || typeof anchor.headHash !== 'string') {
            add('audit', 'audit.anchor-malformed', 'error', 'Audit anchor file is malformed');
          } else if (result.entries < anchor.entries) {
            add(
              'audit',
              'audit.truncated',
              'error',
              `Audit log tail truncated: anchor commits to ${anchor.entries} entries but log has ${result.entries}`
            );
          } else if (result.entries === anchor.entries && lastHash !== anchor.headHash) {
            add(
              'audit',
              'audit.anchor-mismatch',
              'error',
              'Audit log head does not match its anchor (chain rewritten)'
            );
          } else if (result.entries > anchor.entries) {
            add(
              'audit',
              'audit.ahead-of-anchor',
              'warn',
              `Audit log has ${result.entries - anchor.entries} entries beyond its anchor (${anchor.entries}) — crash during write, or unanchored appends`
            );
          } else if (result.valid) {
            add(
              'audit',
              'audit.anchored',
              'pass',
              `Audit log is anchored at ${anchor.entries} entries; tail truncation would be detected`
            );
          }
          if (anchor.signature !== undefined && !env.MATIMO_AUDIT_ANCHOR_SECRET) {
            add(
              'audit',
              'audit.anchor-signed-unverified',
              'warn',
              'Audit anchor is signed but MATIMO_AUDIT_ANCHOR_SECRET is not set here, so doctor cannot verify the signature'
            );
          }
        } catch (err) {
          add(
            'audit',
            'audit.anchor-malformed',
            'error',
            `Audit anchor file could not be read: ${(err as Error).message.split('\n')[0]}`
          );
        }
      }
    }
  }

  const errors = checks.filter((c) => c.severity === 'error').length;
  const warnings = checks.filter((c) => c.severity === 'warn').length;
  const strict = options.strict === true;
  return {
    ok: errors === 0 && (!strict || warnings === 0),
    strict,
    root,
    errors,
    warnings,
    checks,
  };
}

const CATEGORY_TITLES: Record<DoctorCheck['category'], string> = {
  runtime: 'Runtime',
  config: 'Config / policy',
  tools: 'Tools',
  reviewer: 'Reviewer wiring',
  audit: 'Audit',
};
const SEVERITY_ICONS: Record<DoctorSeverity, string> = {
  pass: '✅',
  info: 'ℹ️ ',
  warn: '⚠️ ',
  error: '❌',
};

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = ['\n🩺 Matimo Doctor — Checking your setup...\n'];
  for (const category of Object.keys(CATEGORY_TITLES) as DoctorCheck['category'][]) {
    const inCategory = report.checks.filter((c) => c.category === category);
    if (inCategory.length === 0) continue;
    lines.push(`${CATEGORY_TITLES[category]}:`);
    for (const check of inCategory) {
      lines.push(`  ${SEVERITY_ICONS[check.severity]} ${check.message}`);
      if (check.hint && check.severity !== 'pass') lines.push(`     ${check.hint}`);
    }
    lines.push('');
  }
  lines.push('─'.repeat(60));
  if (report.errors === 0 && report.warnings === 0) {
    lines.push('\n✅ Matimo is ready! No issues found.\n');
  } else {
    if (report.errors > 0)
      lines.push(`\n❌ ${report.errors} error(s) found — fix before using Matimo.`);
    if (report.warnings > 0) {
      lines.push(
        `⚠️  ${report.warnings} warning(s) found${report.strict ? ' (failing: --strict)' : ''}.`
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

export async function doctorCommand(args: string[] = []): Promise<void> {
  let options: DoctorOptions & { help?: boolean };
  try {
    options = parseDoctorArgs(args);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
    return;
  }
  if (options.help) {
    console.info(DOCTOR_HELP);
    return;
  }
  const report = await runDoctor(options);
  if (options.json) {
    console.info(JSON.stringify(report, null, 2));
  } else {
    console.info(formatDoctorReport(report));
  }
  if (!report.ok) process.exit(1);
}
