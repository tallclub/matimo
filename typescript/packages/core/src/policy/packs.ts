/**
 * Built-in policy packs: ready-made rule sets for common agent workflows.
 *
 * A policy pack is plain data — an ordered list of rules.
 * `evaluatePolicyPack` walks the rules in order; the first rule whose
 * tool-name pattern matches and whose optional parameter condition holds
 * decides the call. When no rule matches, the pack's default decision
 * applies (`allow` for every built-in pack, so a pack only ever *adds*
 * gates for the workflow it describes).
 *
 * Packs are advisory inputs to your own gate, not a replacement for the
 * policy engine: wire the decision into your approval flow, e.g. treat
 * `require_approval` as "ask a human" and `block` as "never run".
 * Thresholds are starting points — copy a pack with `createPolicyPack`
 * and tune the numbers to your business.
 *
 * Money units: thresholds are in *major* currency units (e.g. dollars),
 * except the `stripe_*` rules, whose `amount` is in *minor* units (cents
 * for USD-style currencies) and whose thresholds are scaled accordingly —
 * a $150 Stripe refund is `amount: 15000` and must not trip a
 * "over 10000" block. Params named `*_cents` / `*_minor` / `*_paise` are
 * converted from minor units before comparison. For zero-decimal
 * currencies (e.g. JPY) Stripe amounts are already major units; copy the
 * pack and retune. Read rules carry write-verb exclusions so a write
 * named like a read (`update_refund_status`) is never classified `allow`.
 *
 * Mirrors: python/packages/core/src/matimo/policy/packs.py
 */

export type PackDecision = 'allow' | 'require_approval' | 'block';
export type PackRiskLevel = 'low' | 'medium' | 'high' | 'critical';

const DECISIONS: readonly string[] = ['allow', 'require_approval', 'block'];
const RISK_BY_DECISION: Record<PackDecision, PackRiskLevel> = {
  allow: 'low',
  require_approval: 'high',
  block: 'critical',
};
const SEVERITY: Record<PackDecision, number> = {
  allow: 0,
  require_approval: 1,
  block: 2,
};

/** One rule in a policy pack. Mirrors PolicyPackRule in packs.py. */
export interface PolicyPackRule {
  id: string;
  description: string;
  decision: PackDecision;
  toolPatterns: string[];
  /** Optional exclusions: a tool name matching any of these never matches
   * the rule, however well it matches toolPatterns. Read rules use this
   * to keep writes named like reads (`update_refund_status`) out. */
  excludeToolPatterns?: string[];
  /** Optional numeric condition: first present numeric param among
   * amountParams is compared with amountThreshold using amountOp. */
  amountParams?: string[];
  amountOp?: 'gt' | 'gte' | 'lt' | 'lte';
  amountThreshold?: number;
  /** Optional equality condition on a single param (strings compare
   * case-insensitively). */
  paramEquals?: [string, unknown];
  riskLevel?: PackRiskLevel;
}

/** A named, ordered rule set. Mirrors PolicyPack in packs.py. */
export interface PolicyPack {
  name: string;
  description: string;
  rules: PolicyPackRule[];
  defaultDecision: PackDecision;
}

/** Result of evaluating one call against a pack. Mirrors packs.py. */
export interface PolicyPackEvaluation {
  pack: string;
  toolName: string;
  decision: PackDecision;
  ruleId: string | null;
  reason: string;
  riskLevel: PackRiskLevel;
}

// Minor-unit param names first: an explicit `amount_cents` wins over a
// bare `amount`, and is converted to major units before comparison.
const AMOUNT = [
  'amount_cents',
  'refund_amount_cents',
  'amount_minor',
  'amount_paise',
  'amount',
  'refund_amount',
  'value',
  'total',
];
const PAYMENT_AMOUNT = [
  'amount_cents',
  'payment_amount_cents',
  'amount_minor',
  'amount_paise',
  'amount',
  'payment_amount',
  'value',
  'total',
];
// Stripe `amount` is already minor units, so stripe rules read the raw
// params (no *_cents conversion) against minor-unit thresholds.
const STRIPE_AMOUNT = ['amount', 'refund_amount', 'value', 'total'];
const STRIPE_PAYMENT_AMOUNT = ['amount', 'payment_amount', 'value', 'total'];
const MINOR_UNIT_SUFFIXES = ['_cents', '_minor', '_paise'];
// Write verbs as name segments, used to exclude writes from read rules.
const WRITE_EXCLUDES = [
  'update_*',
  '*_update*',
  'set_*',
  '*_set_*',
  'create_*',
  '*_create*',
  'delete_*',
  '*_delete*',
  'modify_*',
  '*_modify*',
  'edit_*',
  '*_edit*',
  'change_*',
  '*_change*',
  'close_*',
  '*_close*',
  'cancel_*',
  '*_cancel*',
  'send_*',
  '*_send*',
  'write_*',
  '*_write*',
  'approve_*',
  '*_approve*',
  'reject_*',
  '*_reject*',
  'process_*',
  '*_process*',
  'merge_*',
  '*_merge*',
  'purge_*',
  '*_purge*',
  'remove_*',
  '*_remove*',
  'adjust_*',
  '*_adjust*',
  'void_*',
  '*_void*',
];
const ROWS = ['row_count', 'rows', 'record_count', 'limit'];
const RECIPIENTS = ['recipient_count', 'recipients_count', 'audience_size'];

const REFUNDS: PolicyPack = {
  name: 'refunds',
  description:
    'Customer refunds and chargebacks: small refunds flow, large ones need a human, extreme or invalid ones never run.',
  defaultDecision: 'allow',
  rules: [
    {
      id: 'refunds.read',
      description: 'Reading refund status is safe.',
      decision: 'allow',
      toolPatterns: ['*refund*status*', 'get_*refund*', 'list_*refund*', '*chargeback*status*'],
      excludeToolPatterns: WRITE_EXCLUDES,
    },
    {
      id: 'refunds.negative-amount',
      description: 'A refund amount below zero is invalid.',
      decision: 'block',
      toolPatterns: ['*refund*', '*chargeback*'],
      amountParams: AMOUNT,
      amountOp: 'lt',
      amountThreshold: 0,
    },
    {
      id: 'refunds.block-stripe-over-10000',
      description:
        'Stripe refunds over 1000000 minor units (10000 major units, e.g. $10,000) are blocked outright. Stripe amounts are in cents, not dollars.',
      decision: 'block',
      toolPatterns: ['stripe_*refund*', 'stripe_*chargeback*'],
      amountParams: STRIPE_AMOUNT,
      amountOp: 'gt',
      amountThreshold: 1000000,
    },
    {
      id: 'refunds.approve-stripe-over-500',
      description:
        'Stripe refunds over 50000 minor units (500 major units, e.g. $500) need human approval. Stripe amounts are in cents, not dollars.',
      decision: 'require_approval',
      toolPatterns: ['stripe_*refund*', 'stripe_*chargeback*'],
      amountParams: STRIPE_AMOUNT,
      amountOp: 'gt',
      amountThreshold: 50000,
    },
    {
      id: 'refunds.approve-stripe-any',
      description: 'Any other Stripe refund or chargeback needs approval.',
      decision: 'require_approval',
      toolPatterns: ['stripe_*refund*', 'stripe_*chargeback*'],
    },
    {
      id: 'refunds.block-over-10000',
      description:
        'Refunds over 10000 major currency units (e.g. dollars) are blocked outright. *_cents/*_minor params are converted first.',
      decision: 'block',
      toolPatterns: ['*refund*', '*chargeback*'],
      amountParams: AMOUNT,
      amountOp: 'gt',
      amountThreshold: 10000,
    },
    {
      id: 'refunds.approve-over-500',
      description:
        'Refunds over 500 major currency units (e.g. dollars) need human approval. *_cents/*_minor params are converted first.',
      decision: 'require_approval',
      toolPatterns: ['*refund*', '*chargeback*'],
      amountParams: AMOUNT,
      amountOp: 'gt',
      amountThreshold: 500,
    },
    {
      id: 'refunds.approve-any',
      description: 'Any other refund or chargeback needs approval.',
      decision: 'require_approval',
      toolPatterns: ['*refund*', '*chargeback*'],
    },
  ],
};

const SUPPORT: PolicyPack = {
  name: 'support',
  description:
    'Customer support: reads flow, outbound messages and destructive ticket actions need a human, bulk sends are blocked.',
  defaultDecision: 'allow',
  rules: [
    {
      id: 'support.read',
      description: 'Reading tickets and customers is safe.',
      decision: 'allow',
      toolPatterns: [
        'get_*ticket*',
        'list_*ticket*',
        'search_*ticket*',
        'get_*customer*',
        'search_*customer*',
        '*ticket*status*',
      ],
      excludeToolPatterns: WRITE_EXCLUDES,
    },
    {
      id: 'support.block-bulk-over-100',
      description: 'Messaging more than 100 recipients at once is blocked.',
      decision: 'block',
      toolPatterns: ['*send*', '*message*', '*reply*', '*email*'],
      amountParams: RECIPIENTS,
      amountOp: 'gt',
      amountThreshold: 100,
    },
    {
      id: 'support.approve-bulk-over-10',
      description: 'Messaging more than 10 recipients needs approval.',
      decision: 'require_approval',
      toolPatterns: ['*send*', '*message*', '*reply*', '*email*'],
      amountParams: RECIPIENTS,
      amountOp: 'gt',
      amountThreshold: 10,
    },
    {
      id: 'support.approve-outbound',
      description: 'Outbound customer messages need approval.',
      decision: 'require_approval',
      toolPatterns: ['*send*message*', '*send*email*', '*reply*', '*respond*'],
    },
    {
      id: 'support.approve-destructive',
      description: 'Closing, deleting or updating tickets/customers needs approval.',
      decision: 'require_approval',
      toolPatterns: [
        '*delete*ticket*',
        '*close*ticket*',
        '*delete*customer*',
        '*merge*ticket*',
        '*update*ticket*',
        '*update*customer*',
        '*set*ticket*status*',
        '*set*customer*status*',
      ],
    },
  ],
};

const FINANCE: PolicyPack = {
  name: 'finance',
  description:
    'Money movement: reads flow, payments need a human, very large payments and ledger deletion never run.',
  defaultDecision: 'allow',
  rules: [
    {
      id: 'finance.read',
      description: 'Reading balances and reports is safe.',
      decision: 'allow',
      toolPatterns: [
        'get_*balance*',
        'list_*transaction*',
        'get_*invoice*',
        'list_*invoice*',
        '*report*view*',
        'get_*report*',
      ],
      excludeToolPatterns: WRITE_EXCLUDES,
    },
    {
      id: 'finance.block-delete-ledger',
      description: 'Deleting ledger/journal records is blocked.',
      decision: 'block',
      toolPatterns: ['*delete*ledger*', '*delete*journal*', '*purge*transaction*'],
    },
    {
      id: 'finance.negative-amount',
      description: 'A payment amount below zero is invalid.',
      decision: 'block',
      toolPatterns: ['*payment*', '*payout*', '*transfer*'],
      amountParams: PAYMENT_AMOUNT,
      amountOp: 'lt',
      amountThreshold: 0,
    },
    {
      id: 'finance.block-stripe-over-50000',
      description:
        'Stripe payments over 5000000 minor units (50000 major units, e.g. $50,000) are blocked outright. Stripe amounts are in cents, not dollars.',
      decision: 'block',
      toolPatterns: ['stripe_*payment*', 'stripe_*payout*', 'stripe_*transfer*'],
      amountParams: STRIPE_PAYMENT_AMOUNT,
      amountOp: 'gt',
      amountThreshold: 5000000,
    },
    {
      id: 'finance.approve-stripe-over-1000',
      description:
        'Stripe payments over 100000 minor units (1000 major units, e.g. $1,000) need human approval. Stripe amounts are in cents, not dollars.',
      decision: 'require_approval',
      toolPatterns: ['stripe_*payment*', 'stripe_*payout*', 'stripe_*transfer*'],
      amountParams: STRIPE_PAYMENT_AMOUNT,
      amountOp: 'gt',
      amountThreshold: 100000,
    },
    {
      id: 'finance.approve-stripe-any',
      description: 'Any other Stripe payment, payout or transfer needs approval.',
      decision: 'require_approval',
      toolPatterns: ['stripe_*payment*', 'stripe_*payout*', 'stripe_*transfer*'],
    },
    {
      id: 'finance.block-over-50000',
      description:
        'Payments over 50000 major currency units (e.g. dollars) are blocked outright. *_cents/*_minor params are converted first.',
      decision: 'block',
      toolPatterns: ['*payment*', '*payout*', '*transfer*'],
      amountParams: PAYMENT_AMOUNT,
      amountOp: 'gt',
      amountThreshold: 50000,
    },
    {
      id: 'finance.approve-over-1000',
      description:
        'Payments over 1000 major currency units (e.g. dollars) need human approval. *_cents/*_minor params are converted first.',
      decision: 'require_approval',
      toolPatterns: ['*payment*', '*payout*', '*transfer*'],
      amountParams: PAYMENT_AMOUNT,
      amountOp: 'gt',
      amountThreshold: 1000,
    },
    {
      id: 'finance.approve-any',
      description: 'Any payment, payout, transfer or sent invoice needs approval.',
      decision: 'require_approval',
      toolPatterns: [
        '*payment*',
        '*payout*',
        '*transfer*',
        '*send*invoice*',
        '*update*balance*',
        '*set*balance*',
        '*adjust*balance*',
      ],
    },
  ],
};

const EXPORTS: PolicyPack = {
  name: 'exports',
  description:
    'Data exports: small exports need a human, huge exports and exports including secrets never run.',
  defaultDecision: 'allow',
  rules: [
    {
      id: 'exports.block-secrets',
      description: 'Exports including secrets are blocked.',
      decision: 'block',
      toolPatterns: ['*export*', '*download*', '*dump*'],
      paramEquals: ['include_secrets', true],
    },
    {
      id: 'exports.block-over-100000-rows',
      description: 'Exports over 100000 rows are blocked outright.',
      decision: 'block',
      toolPatterns: ['*export*', '*download*', '*dump*'],
      amountParams: ROWS,
      amountOp: 'gt',
      amountThreshold: 100000,
    },
    {
      id: 'exports.approve-pii',
      description: 'Exports including PII need human approval.',
      decision: 'require_approval',
      toolPatterns: ['*export*', '*download*', '*dump*'],
      paramEquals: ['include_pii', true],
    },
    {
      id: 'exports.approve-over-1000-rows',
      description: 'Exports over 1000 rows need human approval.',
      decision: 'require_approval',
      toolPatterns: ['*export*', '*download*', '*dump*'],
      amountParams: ROWS,
      amountOp: 'gt',
      amountThreshold: 1000,
    },
    {
      id: 'exports.approve-any',
      description: 'Any export or bulk download needs approval.',
      decision: 'require_approval',
      toolPatterns: ['*export*', '*download*', '*dump*'],
    },
  ],
};

const BUILTIN_PACKS: Record<string, PolicyPack> = {
  [REFUNDS.name]: REFUNDS,
  [SUPPORT.name]: SUPPORT,
  [FINANCE.name]: FINANCE,
  [EXPORTS.name]: EXPORTS,
};

/** All built-in packs, in name order. Mirrors list_policy_packs(). */
export function listPolicyPacks(): PolicyPack[] {
  return Object.keys(BUILTIN_PACKS)
    .sort()
    .map((name) => BUILTIN_PACKS[name]);
}

/** Look up a built-in pack by name. Throws if unknown. */
export function getPolicyPack(name: string): PolicyPack {
  const pack = BUILTIN_PACKS[name.trim().toLowerCase()];
  if (!pack) {
    throw new Error(
      `Unknown policy pack: '${name}'. Available: ${Object.keys(BUILTIN_PACKS).sort().join(', ')}`
    );
  }
  return pack;
}

/** Build a custom pack, validating rule ids, decisions and patterns. */
export function createPolicyPack(
  name: string,
  description: string,
  rules: PolicyPackRule[],
  defaultDecision: PackDecision = 'allow'
): PolicyPack {
  if (!name.trim()) {
    throw new Error('Policy pack name must not be empty');
  }
  if (!DECISIONS.includes(defaultDecision)) {
    throw new Error(`Invalid default decision: '${defaultDecision}'`);
  }
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!rule.id.trim()) {
      throw new Error('Policy pack rule id must not be empty');
    }
    if (seen.has(rule.id)) {
      throw new Error(`Duplicate policy pack rule id: '${rule.id}'`);
    }
    seen.add(rule.id);
    if (!DECISIONS.includes(rule.decision)) {
      throw new Error(`Invalid decision for rule '${rule.id}': '${rule.decision}'`);
    }
    if (!rule.toolPatterns.length || rule.toolPatterns.some((p) => !p.trim())) {
      throw new Error(`Rule '${rule.id}' needs at least one tool pattern`);
    }
    if (rule.excludeToolPatterns?.some((p) => !p.trim())) {
      throw new Error(`Rule '${rule.id}' exclude patterns must not be empty`);
    }
    if ((rule.amountOp === undefined) !== (rule.amountThreshold === undefined)) {
      throw new Error(`Rule '${rule.id}': amountOp and amountThreshold go together`);
    }
    if (rule.amountOp !== undefined && !(rule.amountParams && rule.amountParams.length)) {
      throw new Error(`Rule '${rule.id}': amount condition needs amountParams`);
    }
  }
  return { name: name.trim().toLowerCase(), description, rules, defaultDecision };
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp('^' + escaped.replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  return regex.test(value);
}

function numericParam(params: Record<string, unknown>, names: string[]): number | undefined {
  for (const name of names) {
    const raw = params[name];
    // Numeric strings count too: an amount sent as "20000" must not slip
    // past a threshold that the number 20000 would trip.
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw)
          : undefined;
    if (value !== undefined && Number.isFinite(value)) {
      // Minor-unit params (amount_cents, *_minor, *_paise) are converted
      // to major units so thresholds compare like with like.
      return MINOR_UNIT_SUFFIXES.some((suffix) => name.endsWith(suffix)) ? value / 100 : value;
    }
  }
  return undefined;
}

function amountMatches(rule: PolicyPackRule, params: Record<string, unknown>): boolean {
  if (rule.amountOp === undefined || rule.amountThreshold === undefined) {
    return true;
  }
  const value = numericParam(params, rule.amountParams ?? []);
  if (value === undefined) {
    return false;
  }
  const threshold = rule.amountThreshold;
  if (rule.amountOp === 'gt') return value > threshold;
  if (rule.amountOp === 'gte') return value >= threshold;
  if (rule.amountOp === 'lt') return value < threshold;
  return value <= threshold;
}

function equalsMatches(rule: PolicyPackRule, params: Record<string, unknown>): boolean {
  if (!rule.paramEquals) {
    return true;
  }
  const [name, expected] = rule.paramEquals;
  if (!(name in params)) {
    return false;
  }
  const actual = params[name];
  if (typeof actual === 'string' && typeof expected === 'string') {
    return actual.toLowerCase() === expected.toLowerCase();
  }
  return actual === expected;
}

function resolvePack(pack: string | PolicyPack): PolicyPack {
  return typeof pack === 'string' ? getPolicyPack(pack) : pack;
}

/** Evaluate one tool call against a pack. First matching rule wins. */
export function evaluatePolicyPack(
  pack: string | PolicyPack,
  toolName: string,
  params: Record<string, unknown> = {}
): PolicyPackEvaluation {
  const resolved = resolvePack(pack);
  for (const rule of resolved.rules) {
    if (!rule.toolPatterns.some((p) => globMatches(p, toolName))) {
      continue;
    }
    if (rule.excludeToolPatterns?.some((p) => globMatches(p, toolName))) {
      continue;
    }
    if (!amountMatches(rule, params)) {
      continue;
    }
    if (!equalsMatches(rule, params)) {
      continue;
    }
    return {
      pack: resolved.name,
      toolName,
      decision: rule.decision,
      ruleId: rule.id,
      reason: rule.description,
      riskLevel: rule.riskLevel ?? RISK_BY_DECISION[rule.decision],
    };
  }
  return {
    pack: resolved.name,
    toolName,
    decision: resolved.defaultDecision,
    ruleId: null,
    reason: `No ${resolved.name} rule matched; pack default applies.`,
    riskLevel: RISK_BY_DECISION[resolved.defaultDecision],
  };
}

/**
 * Evaluate against several packs; the most restrictive decision wins.
 * Ties keep the earliest pack's evaluation. Throws on an empty pack list.
 */
export function evaluatePolicyPacks(
  packs: Array<string | PolicyPack>,
  toolName: string,
  params: Record<string, unknown> = {}
): PolicyPackEvaluation {
  if (!packs.length) {
    throw new Error('evaluatePolicyPacks needs at least one pack');
  }
  let best = evaluatePolicyPack(packs[0], toolName, params);
  for (const pack of packs.slice(1)) {
    const candidate = evaluatePolicyPack(pack, toolName, params);
    if (SEVERITY[candidate.decision] > SEVERITY[best.decision]) {
      best = candidate;
    }
  }
  return best;
}
