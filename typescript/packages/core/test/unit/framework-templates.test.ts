import fs from 'fs';
import path from 'path';

/**
 * Framework templates (templates/) stay runnable-shaped: every template has
 * a README, a labelled mock LLM, and the same approval-gated refund tool.
 * The Python SDK asserts the same list.
 */
const templatesDir = path.resolve(__dirname, '../../../../../templates');

const expected: [string, string, string][] = [
  ['langchain', 'python', 'main.py'],
  ['langchain', 'typescript', 'main.ts'],
  ['crewai', 'python', 'main.py'],
  ['openai-agents', 'python', 'main.py'],
  ['openai-agents', 'typescript', 'main.ts'],
  ['mcp', 'python', 'client.py'],
  ['mcp', 'typescript', 'client.ts'],
];

describe('framework templates', () => {
  it('every template is complete and labelled', () => {
    for (const [framework, language, entry] of expected) {
      const folder = path.join(templatesDir, framework, language);
      expect(fs.existsSync(path.join(folder, 'README.md'))).toBe(true);
      expect(fs.existsSync(path.join(folder, '.env.example'))).toBe(true);
      expect(
        fs.existsSync(
          path.join(folder, language === 'python' ? 'requirements.txt' : 'package.json')
        )
      ).toBe(true);

      const source = fs.readFileSync(path.join(folder, entry), 'utf8');
      expect(source).toContain('MOCK LLM');

      const definition = fs.readFileSync(
        path.join(folder, 'tools', 'issue_refund', 'definition.yaml'),
        'utf8'
      );
      expect(definition).toContain('name: issue_refund');
      expect(definition).toContain('risk: high');
      expect(definition).toContain('requires_approval: true');
    }
  });

  it('index lists every framework', () => {
    const index = fs.readFileSync(path.join(templatesDir, 'README.md'), 'utf8');
    for (const framework of ['LangChain', 'CrewAI', 'OpenAI Agents', 'MCP']) {
      expect(index).toContain(framework);
    }
  });
});
