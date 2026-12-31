/**
 * Matimo skills example — SKILL.md playbooks agents discover by meaning.
 *
 * Matimo OSS ships 7 bundled skills (Agent Skills spec) and semantic
 * search over them. Creating a new skill is approval-gated like any
 * consequential write; after reload the next agent finds it by search
 * and loads its content into context.
 *
 * Run:  npm install && npm run skills   (matimo@0.5.0)
 * Human approval answer is scripted; in production the callback is
 * your Slack / dashboard / CLI prompt.
 */
import assert from "node:assert";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MatimoInstance, setGlobalMatimoInstance } from "matimo";

const HERE = dirname(fileURLToPath(import.meta.url));

const SKILL = `---
name: refund-playbook
description: How support agents must handle refund requests, limits and escalation
---

# Refund Playbook

## Limits
- Refunds up to $50: agent may issue after approval.
- Refunds above $50: escalate to a human lead.

## Escalation
Never refund to a different card than the original payment method.
`;

type SearchResult = {
  results: Array<{ name: string; relevanceScore: number }>;
};

async function main(): Promise<void> {
  const skillsDir = join(HERE, "my-skills");
  rmSync(skillsDir, { recursive: true, force: true });
  mkdirSync(skillsDir, { recursive: true });

  const matimo = await MatimoInstance.init({
    // autoDiscover loads the bundled core tools (matimo_search_skills,
    // matimo_create_skill, ...) from @matimo/core; the 7 bundled
    // skills are loaded by default.
    autoDiscover: true,
    skillPaths: [skillsDir],
    policyConfig: { enableHITL: true, allowFunctionTools: true },
    onApproval: async (req) => {
      console.log(`[human]    approval asked: ${req.toolName} -> APPROVE`);
      return true;
    },
    onHITL: async (req) => {
      console.log(`[matimo]   HELD for human approval: ${req.toolName}`);
      return true;
    },
    defaultSkillWriteDir: skillsDir,
    logLevel: "error",
  });

  // matimo_search_skills / matimo_create_skill look the instance up
  // via the global registry in the TS SDK, so register it explicitly.
  setGlobalMatimoInstance(matimo);

  const names = matimo.listSkills().map((s) => s.name);
  console.log(`[skill]    bundled skills loaded: ${names.length}`);
  console.log(`[skill]    ${names.join(", ")}`);
  assert.equal(names.length, 7);

  console.log('[agent]    search: "create a tool safely, human approval"');
  let result = (await matimo.execute("matimo_search_skills", {
    query: "create a new tool safely with human approval",
    limit: 2,
  })) as SearchResult;
  result.results.forEach((hit, i) => {
    console.log(
      `[skill]    ${i + 1}. ${hit.name} score=${hit.relevanceScore.toFixed(2)}`,
    );
  });
  assert.ok(result.results.length > 0);

  console.log("[agent]    matimo_create_skill(name='refund-playbook')");
  await matimo.execute("matimo_create_skill", {
    name: "refund-playbook",
    content: SKILL,
    target_dir: skillsDir,
  });
  console.log("[skill]    created my-skills/refund-playbook/SKILL.md");
  const reloaded = await matimo.reloadSkills();
  console.log(
    `[skill]    reloadSkills -> loaded=${reloaded.loaded} (${matimo.listSkills().length} total)`,
  );
  assert.equal(matimo.listSkills().length, 8);

  console.log('[agent]    search: "refund limits escalation"');
  result = (await matimo.execute("matimo_search_skills", {
    query: "refund limits escalation",
    limit: 2,
  })) as SearchResult;
  const hit = result.results[0];
  console.log(
    `[skill]    1. ${hit.name} score=${hit.relevanceScore.toFixed(2)}`,
  );
  assert.equal(hit.name, "refund-playbook");
  const content = matimo.getSkillContent("refund-playbook") ?? "";
  const line = content.split("\n").find((l) => l.includes("above $50")) ?? "";
  console.log(`[agent]    loaded: "${line.replace(/^- /, "").trim()}"`);
  console.log("[matimo]   Governed skills, not just governed tools.");
  await matimo.close();
}

await main();
