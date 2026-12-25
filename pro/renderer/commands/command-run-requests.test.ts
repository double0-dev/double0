import { describe, expect, it, vi } from 'vitest';
import { onCommandRunRequest, requestCommandRun } from './command-run-requests';

const req = (id: string) => ({ id, name: id, command: `pnpm ${id}`, openPreview: false });

describe('command run requests', () => {
  it('delivers a request to the listening dock of that session only', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onCommandRunRequest('run-a', a);
    const offB = onCommandRunRequest('run-b', b);
    requestCommandRun('run-a', req('dev'));
    expect(a).toHaveBeenCalledWith(req('dev'));
    expect(b).not.toHaveBeenCalled();
    offA();
    offB();
  });

  // A palette pick can land while the session's view is still mounting: the
  // run must not be lost, and must not run twice.
  it('holds a request made before the dock listens, and hands it over once', () => {
    requestCommandRun('run-c', req('build'));
    const listener = vi.fn();
    const off = onCommandRunRequest('run-c', listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(req('build'));
    off();
    const again = vi.fn();
    onCommandRunRequest('run-c', again)();
    expect(again).not.toHaveBeenCalled();
  });

  it('keeps a newer listener when an older one unsubscribes late', () => {
    const old = vi.fn();
    const offOld = onCommandRunRequest('run-d', old);
    const fresh = vi.fn();
    const offFresh = onCommandRunRequest('run-d', fresh);
    offOld();
    requestCommandRun('run-d', req('test'));
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(old).not.toHaveBeenCalled();
    offFresh();
  });
});
