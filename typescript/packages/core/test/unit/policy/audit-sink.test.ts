import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AUDIT_GENESIS_HASH,
  FileAuditAnchorStore,
  JsonlFileSink,
  canonicalJson,
  createAuditAnchor,
  defaultAuditAnchorPath,
  hashAuditEntry,
  isSecretKey,
  redactSecrets,
  verifyAuditLog,
} from '../../../src/policy/audit-sink';
import type { AuditAnchor, AuditAnchorStore, AuditSink } from '../../../src/policy/audit-sink';
import type { MatimoEvent } from '../../../src/policy/events';
import { MatimoInstance } from '../../../src/matimo-instance';

/**
 * Hash-chain and redaction rules come from conformance/audit/hash-chain.json,
 * which the Python SDK's test_audit_sink.py asserts too.
 */
const spec = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../../../conformance/audit/hash-chain.json'),
    'utf8'
  )
) as {
  genesisPrevHash: string;
  canonicalJsonExample: { value: unknown; expected: string };
  secretKeys: Record<string, boolean>;
  entries: {
    event: MatimoEvent;
    expected: { seq: number; prevHash: string; event: unknown; hash: string };
  }[];
  anchor: {
    entries: number;
    headHash: string;
    unsigned: AuditAnchor;
    secret: string;
    signature: string;
    truncation: { keepEntries: number; valid: boolean; reasonContains: string };
  };
};

const event = (toolName: string): MatimoEvent => ({
  type: 'tool:execution_denied',
  toolName,
  reason: 'denied',
  timestamp: '2026-09-30T00:00:00.000Z',
});

describe('audit sink', () => {
  let dir: string;
  let logFile: string;

  beforeEach(() => {
    delete process.env.MATIMO_AUDIT_ANCHOR_SECRET;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matimo-audit-'));
    logFile = path.join(dir, 'logs', 'audit.jsonl');
  });

  afterEach(() => {
    delete process.env.MATIMO_AUDIT_ANCHOR_SECRET;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('conformance', () => {
    it('uses the shared genesis hash', () => {
      expect(AUDIT_GENESIS_HASH).toBe(spec.genesisPrevHash);
    });

    it('serialises canonical JSON as specified', () => {
      expect(canonicalJson(spec.canonicalJsonExample.value)).toBe(
        spec.canonicalJsonExample.expected
      );
    });

    it.each(Object.entries(spec.secretKeys))('isSecretKey(%s) is %s', (key, secret) => {
      expect(isSecretKey(key)).toBe(secret);
    });

    it('writes the specified entries', () => {
      const sink = new JsonlFileSink(logFile);
      spec.entries.forEach((e) => sink.write(e.event));
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      expect(lines.map((l) => JSON.parse(l))).toEqual(spec.entries.map((e) => e.expected));
    });

    it('anchors the specified chain head, unsigned and signed', () => {
      const sink = new JsonlFileSink(logFile);
      spec.entries.forEach((e) => sink.write(e.event));
      expect(sink.head).toEqual({ entries: spec.anchor.entries, headHash: spec.anchor.headHash });
      expect(sink.anchor()).toEqual(spec.anchor.unsigned);
      expect(JSON.parse(fs.readFileSync(defaultAuditAnchorPath(logFile), 'utf8'))).toEqual(
        spec.anchor.unsigned
      );
      expect(
        createAuditAnchor(spec.anchor.entries, spec.anchor.headHash, spec.anchor.secret)
      ).toEqual({ ...spec.anchor.unsigned, signature: spec.anchor.signature });
      expect(verifyAuditLog(logFile)).toEqual({
        valid: true,
        entries: spec.anchor.entries,
        headHash: spec.anchor.headHash,
        anchored: true,
        anchorEntries: spec.anchor.entries,
      });
    });

    it('detects the specified tail truncation', () => {
      const sink = new JsonlFileSink(logFile);
      spec.entries.forEach((e) => sink.write(e.event));
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
      fs.writeFileSync(
        logFile,
        lines.slice(0, spec.anchor.truncation.keepEntries).join('\n') + '\n'
      );
      const result = verifyAuditLog(logFile);
      expect(result.valid).toBe(spec.anchor.truncation.valid);
      expect(result.reason).toContain(spec.anchor.truncation.reasonContains);
    });
  });

  it('redacts nested secret keys and drops undefined values', () => {
    expect(
      redactSecrets({ a: [{ password: 'p', keep: 1 }], b: undefined, c: null, token: { x: 1 } })
    ).toEqual({ a: [{ password: '[REDACTED]', keep: 1 }], c: null, token: '[REDACTED]' });
  });

  it('continues the chain of an existing log', () => {
    new JsonlFileSink(logFile).write(event('a'));
    new JsonlFileSink(logFile).write(event('b'));
    const [first, second] = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(first.hash);
    expect(verifyAuditLog(logFile)).toMatchObject({
      valid: true,
      entries: 2,
      anchored: true,
      anchorEntries: 2,
    });
  });

  it('starts a fresh chain for an empty file', () => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, '\n');
    new JsonlFileSink(logFile).write(event('a'));
    expect(verifyAuditLog(logFile)).toMatchObject({
      valid: true,
      entries: 1,
      anchored: true,
      anchorEntries: 1,
    });
  });

  it('refuses to continue a log whose last line is not an entry', () => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, '{"hello":"world"}\n');
    expect(() => new JsonlFileSink(logFile)).toThrow(/Refusing to continue audit log/);
  });

  describe('verifyAuditLog', () => {
    const writeThree = () => {
      const sink = new JsonlFileSink(logFile);
      ['a', 'b', 'c'].forEach((n) => sink.write(event(n)));
      return fs.readFileSync(logFile, 'utf8').trim().split('\n');
    };

    it('detects an edited event', () => {
      const lines = writeThree();
      lines[1] = lines[1].replace('"toolName":"b"', '"toolName":"z"');
      fs.writeFileSync(logFile, lines.join('\n'));
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        entries: 1,
        anchored: false,
        anchorEntries: 3,
        line: 2,
        reason: 'hash does not match the entry',
      });
    });

    it('detects a deleted line', () => {
      const lines = writeThree();
      fs.writeFileSync(logFile, [lines[0], lines[2]].join('\n'));
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        line: 2,
        reason: 'expected seq 2, got 3',
      });
    });

    it('detects a re-hashed line that breaks the chain', () => {
      const lines = writeThree();
      const forged = JSON.parse(lines[1]);
      forged.prevHash = AUDIT_GENESIS_HASH;
      forged.hash = hashAuditEntry(forged.seq, forged.prevHash, forged.event);
      lines[1] = JSON.stringify(forged);
      fs.writeFileSync(logFile, lines.join('\n'));
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        line: 2,
        reason: 'prevHash does not match the previous entry',
      });
    });

    it('detects a line that is not JSON', () => {
      const lines = writeThree();
      lines[2] = 'garbage';
      fs.writeFileSync(logFile, lines.join('\n'));
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        entries: 2,
        line: 3,
        reason: 'not valid JSON',
      });
    });
  });

  describe('chain-head anchoring (tail truncation)', () => {
    const writeN = (n: number, options?: ConstructorParameters<typeof JsonlFileSink>[1]) => {
      const sink = new JsonlFileSink(logFile, options);
      for (let i = 0; i < n; i++) sink.write(event(`t${i}`));
      return sink;
    };
    const lines = () => fs.readFileSync(logFile, 'utf8').trim().split('\n');

    it('detects removing the last 2 of 14 entries (B5)', () => {
      writeN(14);
      expect(verifyAuditLog(logFile)).toMatchObject({ valid: true, entries: 14, anchored: true });
      fs.writeFileSync(logFile, lines().slice(0, 12).join('\n') + '\n');
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        entries: 12,
        anchored: false,
        anchorEntries: 14,
        reason: 'audit log tail truncated: anchor commits to 14 entries but log has 12',
      });
    });

    it('detects truncating to empty and deleting the log outright', () => {
      writeN(3);
      fs.writeFileSync(logFile, '');
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        entries: 0,
        reason: expect.stringContaining('tail truncated'),
      });
      fs.rmSync(logFile);
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        entries: 0,
        reason: expect.stringContaining('audit log is missing'),
      });
    });

    it('detects a whole chain rewritten to the same length', () => {
      writeN(3);
      const other = path.join(dir, 'other.jsonl');
      const forged = new JsonlFileSink(other, { anchorStore: null });
      ['x', 'y', 'z'].forEach((n) => forged.write(event(n)));
      fs.copyFileSync(other, logFile);
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        entries: 3,
        reason: expect.stringContaining('anchor headHash does not match entry 3'),
      });
    });

    it('refuses to reopen (and re-anchor) a truncated or tampered log', () => {
      writeN(3);
      fs.writeFileSync(logFile, lines().slice(0, 1).join('\n') + '\n');
      expect(() => new JsonlFileSink(logFile)).toThrow(/tail truncated/);
      // The anchor still commits to 3: the truncation was not laundered.
      expect(JSON.parse(fs.readFileSync(defaultAuditAnchorPath(logFile), 'utf8')).entries).toBe(3);
    });

    it('reports a legacy unanchored log as valid but not anchored', () => {
      writeN(2, { anchorStore: null });
      expect(fs.existsSync(defaultAuditAnchorPath(logFile))).toBe(false);
      expect(verifyAuditLog(logFile)).toMatchObject({ valid: true, entries: 2, anchored: false });
      expect(verifyAuditLog(logFile, { requireAnchor: true })).toMatchObject({
        valid: false,
        reason: 'audit log has no chain-head anchor',
      });
      // Adopting it with an anchored sink anchors from the next write on.
      new JsonlFileSink(logFile).write(event('c'));
      expect(verifyAuditLog(logFile)).toMatchObject({ valid: true, entries: 3, anchored: true });
      fs.writeFileSync(logFile, lines().slice(0, 2).join('\n') + '\n');
      expect(verifyAuditLog(logFile).valid).toBe(false);
    });

    it('with anchoring disabled, truncation is undetected (documented opt-out)', () => {
      writeN(3, { anchorStore: null });
      fs.writeFileSync(logFile, lines().slice(0, 1).join('\n') + '\n');
      expect(verifyAuditLog(logFile, { anchorStore: null })).toMatchObject({
        valid: true,
        entries: 1,
        anchored: false,
      });
    });

    it('keeps the anchor at a custom path, away from the log', () => {
      const anchorPath = path.join(dir, 'elsewhere', 'anchor.json');
      writeN(2, { anchorPath });
      expect(fs.existsSync(defaultAuditAnchorPath(logFile))).toBe(false);
      expect(verifyAuditLog(logFile, { anchorPath })).toMatchObject({
        valid: true,
        anchored: true,
      });
      fs.writeFileSync(logFile, lines().slice(0, 1).join('\n') + '\n');
      expect(verifyAuditLog(logFile, { anchorPath }).valid).toBe(false);
      expect(() => new JsonlFileSink(logFile, { anchorPath, anchorStore: null })).toThrow(
        /either anchorStore or anchorPath/
      );
      expect(() => verifyAuditLog(logFile, { anchorPath, anchorStore: null })).toThrow(
        /either anchorStore or anchorPath/
      );
    });

    it('supports a custom anchor store and externally published anchors', () => {
      let stored: AuditAnchor | null = null;
      const store: AuditAnchorStore = {
        read: () => stored,
        write: (a) => {
          stored = a;
        },
      };
      const sink = writeN(3, { anchorStore: store });
      expect(stored).toEqual(sink.anchor());
      const published = sink.anchor();
      fs.writeFileSync(logFile, lines().slice(0, 2).join('\n') + '\n');
      expect(verifyAuditLog(logFile, { anchorStore: store }).valid).toBe(false);
      expect(verifyAuditLog(logFile, { anchor: published }).valid).toBe(false);
      expect(verifyAuditLog(logFile, { anchor: null })).toMatchObject({
        valid: true,
        anchored: false,
      });
    });

    it('signs anchors and rejects forged or unverifiable ones', () => {
      const sink = writeN(3, { anchorSecret: 'anchor-secret-1' });
      expect(sink.anchor().signature).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyAuditLog(logFile, { anchorSecret: 'anchor-secret-1' })).toMatchObject({
        valid: true,
        anchored: true,
      });
      expect(verifyAuditLog(logFile, { anchorSecret: 'wrong' })).toMatchObject({
        valid: false,
        reason: 'audit anchor signature does not verify',
      });
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        reason: expect.stringContaining('signed but no anchor secret'),
      });
      // Forge a shorter anchor reusing the signature: it no longer verifies.
      const forged = { ...sink.anchor(), entries: 1, headHash: JSON.parse(lines()[0]).hash };
      expect(
        verifyAuditLog(logFile, { anchor: forged, anchorSecret: 'anchor-secret-1' })
      ).toMatchObject({
        valid: false,
        reason: 'audit anchor signature does not verify',
      });
      expect(() => new JsonlFileSink(logFile)).toThrow(/signed but no anchor secret/);
      expect(() => new JsonlFileSink(logFile, { anchorSecret: 'anchor-secret-1' })).not.toThrow();
    });

    it('reads the anchor secret from the environment', () => {
      process.env.MATIMO_AUDIT_ANCHOR_SECRET = 'env-secret';
      const sink = writeN(1);
      expect(sink.anchor().signature).toBeDefined();
      expect(verifyAuditLog(logFile)).toMatchObject({ valid: true, anchored: true });
    });

    it('rejects an unsigned anchor when a secret is configured', () => {
      writeN(2);
      expect(verifyAuditLog(logFile, { anchorSecret: 's' })).toMatchObject({
        valid: false,
        reason: 'audit anchor is unsigned but an anchor secret is configured',
      });
    });

    it('rejects malformed anchors', () => {
      writeN(2);
      const anchorFile = defaultAuditAnchorPath(logFile);
      for (const bad of [
        'not json',
        '"a string"',
        JSON.stringify({ version: 2, entries: 2, headHash: 'a'.repeat(64) }),
        JSON.stringify({ version: 1, entries: -1, headHash: 'a'.repeat(64) }),
        JSON.stringify({ version: 1, entries: 2, headHash: 'xyz' }),
        JSON.stringify({ version: 1, entries: 0, headHash: 'a'.repeat(64) }),
        JSON.stringify({ version: 1, entries: 2, headHash: 'a'.repeat(64), signature: 'no' }),
      ]) {
        fs.writeFileSync(anchorFile, bad);
        const result = (() => {
          try {
            return verifyAuditLog(logFile);
          } catch (err) {
            return { valid: false, reason: (err as Error).message };
          }
        })();
        expect(result.valid).toBe(false);
        expect(result.reason).toMatch(/malformed|not valid JSON|not an anchor object/);
      }
    });

    it('tolerates a log one entry ahead of its anchor (crash), unless strict', () => {
      writeN(2);
      // Simulate a crash after appending entry 3 but before anchoring it.
      new JsonlFileSink(logFile, { anchorStore: null }).write(event('c'));
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: true,
        entries: 3,
        anchored: false,
        anchorEntries: 2,
      });
      expect(verifyAuditLog(logFile, { strictAnchor: true })).toMatchObject({
        valid: false,
        reason: expect.stringContaining('unanchored entries beyond its anchor'),
      });
      // Reopening accepts it and the next write re-anchors the whole head.
      new JsonlFileSink(logFile).write(event('d'));
      expect(verifyAuditLog(logFile)).toMatchObject({ valid: true, entries: 4, anchored: true });
    });

    it('still detects a rewritten prefix when the log is ahead of its anchor', () => {
      writeN(2);
      const other = path.join(dir, 'other.jsonl');
      const forged = new JsonlFileSink(other, { anchorStore: null });
      ['x', 'y', 'z'].forEach((n) => forged.write(event(n)));
      fs.copyFileSync(other, logFile);
      expect(verifyAuditLog(logFile)).toMatchObject({
        valid: false,
        reason: expect.stringContaining('anchor headHash does not match entry 2'),
      });
    });

    it('verifies an empty log against a genesis anchor', () => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, '');
      const genesis = createAuditAnchor(0, AUDIT_GENESIS_HASH);
      expect(verifyAuditLog(logFile, { anchor: genesis })).toEqual({
        valid: true,
        entries: 0,
        headHash: AUDIT_GENESIS_HASH,
        anchored: true,
        anchorEntries: 0,
      });
      fs.rmSync(logFile);
      expect(verifyAuditLog(logFile, { anchor: genesis })).toMatchObject({
        valid: true,
        entries: 0,
        anchored: true,
      });
    });

    it('throws for a missing log with no anchor (historical behaviour)', () => {
      expect(() => verifyAuditLog(logFile)).toThrow();
    });

    it('FileAuditAnchorStore round-trips and reads missing as null', () => {
      const store = new FileAuditAnchorStore(path.join(dir, 'a', 'anchor.json'));
      expect(store.read()).toBeNull();
      const anchor = createAuditAnchor(5, 'b'.repeat(64));
      store.write(anchor);
      expect(store.read()).toEqual(anchor);
      store.write(createAuditAnchor(6, 'c'.repeat(64)));
      expect(store.read()?.entries).toBe(6);
    });
  });

  describe('MatimoInstance.auditSink', () => {
    let toolDir: string;

    beforeEach(() => {
      toolDir = path.join(dir, 'tools', 'ok');
      fs.mkdirSync(toolDir, { recursive: true });
      fs.writeFileSync(
        path.join(toolDir, 'definition.yaml'),
        "name: ok\nversion: '1.0.0'\nrisk: low\ndescription: d\nexecution:\n  type: function\n  code: './ok.js'\n"
      );
      fs.writeFileSync(
        path.join(toolDir, 'ok.js'),
        'module.exports = async () => ({ success: true });\n'
      );
    });

    it('records events alongside onEvent', async () => {
      const seen: MatimoEvent[] = [];
      const matimo = await MatimoInstance.init({
        toolPaths: [path.dirname(toolDir)],
        logLevel: 'silent',
        onEvent: (e) => seen.push(e),
        auditSink: new JsonlFileSink(logFile),
      });
      await matimo.execute('ok', {});
      const logged = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l).event);
      expect(logged.map((e) => e.type)).toEqual(seen.map((e) => e.type));
      expect(logged).toContainEqual(expect.objectContaining({ type: 'tool:executed' }));
      expect(verifyAuditLog(logFile).valid).toBe(true);
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('disk full');
        },
      ],
      ['rejects', () => Promise.reject(new Error('disk full'))],
    ])('keeps executing when the sink %s', async (_label, write) => {
      const sink: AuditSink = { write };
      const matimo = await MatimoInstance.init({
        toolPaths: [path.dirname(toolDir)],
        logLevel: 'silent',
        auditSink: sink,
      });
      await expect(matimo.execute('ok', {})).resolves.toEqual({ success: true });
      await new Promise((r) => setImmediate(r));
    });
  });
});
