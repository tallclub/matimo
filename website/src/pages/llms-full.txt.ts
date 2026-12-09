import { CORE, page, SITE } from '../lib-llms';

export function GET() {
  const parts = CORE.map(page).map((p) => `# ${p.title}\nSource: ${p.url}\n\n${p.body}`);
  const head = `# Matimo: full documentation for LLMs
> Matimo is an MIT-licensed, policy-governed tool-execution SDK for AI agents (TypeScript and Python). This file concatenates the core documentation pages. Summary and guidance for agents: ${SITE}/llms.txt . Every page below also exists as HTML at the Source URL.
> Versions: this documentation describes 0.5.0 of both SDKs (2026-12-07). A newer release may exist; confirm on npm and PyPI.
> Caveats that apply across all pages: the 15 meta-tools are in both SDKs (create, approve, reload and run were verified with pip install matimo 0.2.0 and with the TypeScript SDK); @matimo/composio is TypeScript only. The audit log is tamper evident, not tamper proof.
`;
  return new Response([head, ...parts].join('\n\n---\n\n') + '\n', {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
