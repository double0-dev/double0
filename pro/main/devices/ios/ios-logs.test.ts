import { describe, expect, it } from 'vitest';
import { crashEntry, parseIps, parseLogStreamLine } from './ios-logs';

/** One line of `log stream --style ndjson`, as the simulator prints it. */
const LINE = JSON.stringify({
  traceID: 1234567890,
  eventMessage: 'Request to https://api.example.com/v1/items failed: timed out',
  eventType: 'logEvent',
  source: null,
  formatString: '%{public}@',
  activityIdentifier: 0,
  subsystem: 'com.acme.production-pipeline',
  category: 'network',
  threadID: 4242,
  senderImageUUID: '00000000-0000-0000-0000-000000000000',
  backtrace: { frames: [] },
  bootUUID: '',
  processImagePath: '/private/var/containers/ProductionPipeline',
  timestamp: '2026-11-30 16:43:41.281613+0100',
  senderImagePath: '/private/var/containers/ProductionPipeline',
  machTimestamp: 1,
  messageType: 'Error',
  processImageUUID: '00000000-0000-0000-0000-000000000000',
  processID: 31337,
  senderProgramCounter: 1,
  parentActivityIdentifier: 0,
  timezoneName: '',
});

describe('parseLogStreamLine', () => {
  it('reads time, level, tag and message from a log event', () => {
    expect(parseLogStreamLine(LINE)).toEqual({
      ts: Date.parse('2026-11-30T15:43:41.281Z'),
      level: 'error',
      source: 'system',
      tag: 'com.acme.production-pipeline:network',
      text: 'Request to https://api.example.com/v1/items failed: timed out',
    });
  });

  it('maps the unified log types to levels, Default as info', () => {
    const level = (messageType: string) =>
      parseLogStreamLine(JSON.stringify({ eventType: 'logEvent', eventMessage: 'm', messageType }))
        ?.level;
    expect(level('Debug')).toBe('debug');
    expect(level('Info')).toBe('info');
    expect(level('Default')).toBe('info');
    expect(level('Fault')).toBe('fault');
    expect(level('Something new')).toBe('info');
  });

  it("reads Apple's own frameworks' errors as info, never as the app's errors", () => {
    const level = (subsystem: string, messageType: string) =>
      parseLogStreamLine(
        JSON.stringify({ eventType: 'logEvent', eventMessage: 'm', subsystem, messageType }),
      )?.level;
    expect(level('com.apple.iohid', 'Error')).toBe('info');
    expect(level('com.apple.CFBundle', 'Fault')).toBe('info');
    expect(level('com.apple.CFBundle', 'Debug')).toBe('debug');
    // The app's own subsystem, or none (NSLog), keeps its level.
    expect(level('com.acme.mobile', 'Error')).toBe('error');
    expect(level('', 'Fault')).toBe('fault');
  });

  it('tags by subsystem alone without a category, and not at all without a subsystem', () => {
    const tag = (o: object) =>
      parseLogStreamLine(JSON.stringify({ eventType: 'logEvent', eventMessage: 'm', ...o }))?.tag;
    expect(tag({ subsystem: 'com.acme.ui', category: '' })).toBe('com.acme.ui');
    expect(tag({ subsystem: '', category: 'network' })).toBeUndefined();
  });

  it('skips the banner the stream prints first', () => {
    expect(
      parseLogStreamLine('Filtering the log data using "process == \\"ProductionPipeline\\""'),
    ).toBeNull();
  });

  it('skips events that are not log messages', () => {
    // Activity and signpost events carry no message the panel can show.
    expect(
      parseLogStreamLine(
        JSON.stringify({ eventType: 'activityCreateEvent', eventMessage: 'started' }),
      ),
    ).toBeNull();
    expect(parseLogStreamLine(JSON.stringify({ eventType: 'logEvent' }))).toBeNull();
    expect(parseLogStreamLine('{ not json')).toBeNull();
    expect(parseLogStreamLine('')).toBeNull();
  });
});

/** An `.ips` crash report: a one-line JSON header, then the report body as JSON. */
const IPS = [
  JSON.stringify({
    app_name: 'ProductionPipeline',
    timestamp: '2026-11-23 23:27:53.00 +0100',
    app_version: '1.4.0',
    slice_uuid: '00000000-0000-0000-0000-000000000000',
    build_version: '42',
    platform: 7,
    bundleID: 'com.acme.production-pipeline',
    share_with_app_devs: 0,
    is_first_party: 0,
    bug_type: '309',
    os_version: 'macOS 26.1 (25B78)',
    name: 'ProductionPipeline',
  }),
  JSON.stringify(
    {
      uptime: 100000,
      procName: 'ProductionPipeline',
      exception: {
        codes: '0x0000000000000001, 0x0000000000000000',
        type: 'EXC_BREAKPOINT',
        signal: 'SIGTRAP',
      },
      asi: {
        'libswiftCore.dylib': [
          'ProductionPipeline/Model.swift:42: Fatal error: Index out of range',
        ],
      },
      faultingThread: 0,
      threads: [
        {
          triggered: true,
          id: 1,
          frames: [
            { imageOffset: 1, symbol: '_assertionFailure(_:_:file:line:flags:)', imageIndex: 1 },
            {
              imageOffset: 2,
              symbol: 'ViewModel.load()',
              sourceFile: 'Model.swift',
              sourceLine: 42,
              imageIndex: 0,
            },
            {
              imageOffset: 3,
              symbol: 'closure #1 in AppView.body.getter',
              sourceFile: 'AppView.swift',
              imageIndex: 0,
            },
            { imageOffset: 4, imageIndex: 2 },
          ],
        },
        { id: 2, frames: [{ imageOffset: 9, symbol: 'mach_msg2_trap', imageIndex: 2 }] },
      ],
      usedImages: [
        { name: 'ProductionPipeline', arch: 'arm64' },
        { name: 'libswiftCore.dylib', arch: 'arm64' },
        { name: 'libsystem_kernel.dylib', arch: 'arm64' },
      ],
    },
    null,
    2,
  ),
].join('\n');

describe('parseIps', () => {
  it('reads the app, exception, reason and the crashed thread', () => {
    expect(parseIps(IPS)).toEqual({
      bundleId: 'com.acme.production-pipeline',
      app: 'ProductionPipeline',
      ts: Date.parse('2026-11-23T22:27:53.000Z'),
      exception: 'EXC_BREAKPOINT (SIGTRAP)',
      reason: 'ProductionPipeline/Model.swift:42: Fatal error: Index out of range',
      frames: [
        'libswiftCore.dylib: _assertionFailure(_:_:file:line:flags:)',
        'ProductionPipeline: ViewModel.load() (Model.swift:42)',
        'ProductionPipeline: closure #1 in AppView.body.getter (AppView.swift)',
        'libsystem_kernel.dylib: ???',
      ],
    });
  });

  it('falls back to the faulting thread index when no thread is marked', () => {
    const [head, body] = [
      IPS.slice(0, IPS.indexOf('\n')),
      JSON.parse(IPS.slice(IPS.indexOf('\n') + 1)),
    ];
    body.threads = [
      { id: 1, frames: [{ symbol: 'idle', imageIndex: 2 }] },
      { id: 2, frames: [{ symbol: 'crashed here', imageIndex: 0 }] },
    ];
    body.faultingThread = 1;
    expect(parseIps(`${head}\n${JSON.stringify(body)}`)?.frames).toEqual([
      'ProductionPipeline: crashed here',
    ]);
  });

  it('caps the frames at 40', () => {
    const head = IPS.slice(0, IPS.indexOf('\n'));
    const body = {
      exception: { type: 'EXC_BAD_ACCESS', signal: 'SIGSEGV' },
      threads: [
        { triggered: true, frames: Array.from({ length: 60 }, (_, i) => ({ symbol: `f${i}` })) },
      ],
    };
    const r = parseIps(`${head}\n${JSON.stringify(body)}`);
    expect(r?.frames).toHaveLength(40);
    expect(r?.exception).toBe('EXC_BAD_ACCESS (SIGSEGV)');
    expect(r?.reason).toBeUndefined();
  });

  it('names a crash with no exception block plainly', () => {
    const r = parseIps(`{}\n{}`);
    expect(r).toMatchObject({ bundleId: null, app: null, exception: 'crash', frames: [] });
  });

  it('answers null for text that is not a crash report', () => {
    expect(parseIps('one line only')).toBeNull();
    expect(parseIps('{"a":1}\nnot json')).toBeNull();
  });
});

describe('crashEntry', () => {
  it('makes one fault entry tagged with the bundle id, frames indented', () => {
    const report = parseIps(IPS);
    expect(report).not.toBeNull();
    const e = crashEntry(report!);
    expect(e).toMatchObject({
      level: 'fault',
      source: 'crash',
      tag: 'com.acme.production-pipeline',
      ts: report!.ts,
    });
    expect(e.text.split('\n').slice(0, 3)).toEqual([
      'ProductionPipeline crashed: EXC_BREAKPOINT (SIGTRAP)',
      'ProductionPipeline/Model.swift:42: Fatal error: Index out of range',
      '  libswiftCore.dylib: _assertionFailure(_:_:file:line:flags:)',
    ]);
  });

  it('says "The app" without a name and leaves out a missing reason', () => {
    const e = crashEntry({ bundleId: null, app: null, ts: 1, exception: 'crash', frames: [] });
    expect(e.text).toBe('The app crashed: crash');
    expect(e.tag).toBeUndefined();
  });
});
