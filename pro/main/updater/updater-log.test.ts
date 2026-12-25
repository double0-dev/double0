import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUpdaterLog, describeErrorForLog, formatLogLine } from './updater-log';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'double0-updater-log-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const at = new Date('2026-08-22T10:00:00.000Z');

describe('formatLogLine', () => {
  it('writes one greppable line: time, level, event, compact data', () => {
    expect(formatLogLine('info', 'check.started', { trigger: 'startup' }, at)).toBe(
      '2026-08-22T10:00:00.000Z info  check.started {"trigger":"startup"}\n',
    );
    expect(formatLogLine('error', 'x', undefined, at)).toBe('2026-08-22T10:00:00.000Z error x\n');
  });
  it('survives unserializable data', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatLogLine('info', 'x', circular, at)).toContain('"unserializable":true');
  });
});

describe('describeErrorForLog', () => {
  it('keeps name/message/code and a trimmed stack, never the raw object', () => {
    const err = Object.assign(new Error('ENOTFOUND releases.example'), { code: 'ENOTFOUND' });
    const d = describeErrorForLog(err);
    expect(d).toMatchObject({
      name: 'Error',
      message: 'ENOTFOUND releases.example',
      code: 'ENOTFOUND',
    });
    expect(String(d.stack).split(' | ').length).toBeLessThanOrEqual(6);
    expect(describeErrorForLog('plain')).toEqual({ value: 'plain' });
  });
});

describe('createUpdaterLog', () => {
  it('creates the directory, appends lines, and records errors with details', () => {
    const path = join(dir, 'nested', 'updater.log');
    const log = createUpdaterLog(path, { now: () => at });
    log.info('check.started', { trigger: 'manual' });
    log.error('check.failed', new Error('boom'), { trigger: 'manual' });
    const text = readFileSync(path, 'utf8');
    expect(text.split('\n').filter(Boolean)).toHaveLength(2);
    expect(text).toContain('info  check.started {"trigger":"manual"}');
    expect(text).toContain(
      'error check.failed {"trigger":"manual","err":{"name":"Error","message":"boom"',
    );
  });

  it('relays electron-updater logger calls under one event', () => {
    const path = join(dir, 'updater.log');
    const log = createUpdaterLog(path, { now: () => at });
    log.electronUpdaterLogger.info('Checking for update');
    log.electronUpdaterLogger.warn({ some: 'object' });
    log.electronUpdaterLogger.error(new Error('sig'));
    log.electronUpdaterLogger.debug('dbg');
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('info  electron-updater {"message":"Checking for update"}');
    expect(lines[1]).toContain('warn  electron-updater {"message":"{\\"some\\":\\"object\\"}"}');
    expect(lines[2]).toContain('error electron-updater {"message":"sig"}');
    expect(lines[3]).toContain('debug electron-updater {"message":"dbg"}');
  });

  it('rotates once past maxBytes and keeps logging', () => {
    const path = join(dir, 'updater.log');
    const log = createUpdaterLog(path, { maxBytes: 200, now: () => at });
    for (let i = 0; i < 10; i++) log.info('event', { i, pad: 'x'.repeat(30) });
    expect(existsSync(`${path}.1`)).toBe(true);
    const current = readFileSync(path, 'utf8');
    expect(current.length).toBeLessThanOrEqual(200);
    expect(current).toContain('"i":9');
  });

  it('never throws on an unwritable path', () => {
    // A folder under a FILE is unwritable everywhere. `/dev/null/…` is not on
    // Windows: it became `C:\dev\null\`, after which every git `--no-index`
    // diff against `/dev/null` came back empty (2026-10-28).
    const file = join(dir, 'a-file');
    writeFileSync(file, '');
    const log = createUpdaterLog(join(file, 'impossible', 'updater.log'));
    expect(() => log.info('x')).not.toThrow();
    expect(() => log.error('y', new Error('z'))).not.toThrow();
  });
});
