import { describe, expect, it } from 'vitest';
import { remoteLaunchRequest, remoteShellRequest } from './remote-shell';

describe('the remote shell request', () => {
  it('carries the overlay only - nothing of this machine', () => {
    const req = remoteShellRequest({
      id: 't1',
      cwd: '/home/emmaw/acme',
      cols: 120,
      rows: 40,
      appVersion: '0.6.4',
    });
    expect(req.hostShell).toBe(true);
    expect(req.file).toBe('');
    expect(req.env).toMatchObject({
      TERM: 'xterm-256color',
      TERM_PROGRAM: 'double0',
      TERM_PROGRAM_VERSION: '0.6.4',
    });
    // The laptop's PATH, HOME or TMPDIR must never reach a Linux host.
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'SHELL', 'USER'])
      expect(req.env).not.toHaveProperty(key);
    expect(req.markerDriven).toBe(false);
    expect(req.typeWhenReady).toBeUndefined();
  });

  it('types a start command plainly and defaults the folder and size', () => {
    const req = remoteShellRequest({
      id: 't1',
      cwd: null,
      initialCommand: ' claude ',
      appVersion: '0.6.4',
    });
    expect(req.cwd).toBe('~');
    expect([req.cols, req.rows]).toEqual([80, 24]);
    expect(req.typeWhenReady).toEqual({ line: 'claude', promptMarks: false });
  });

  it('carries no secret-shaped variable', () => {
    const req = remoteShellRequest({ id: 't1', cwd: '/x', appVersion: '0.6.4' });
    for (const key of Object.keys(req.env)) expect(key).not.toMatch(/TOKEN|SECRET|KEY|PASS/);
  });
});

describe('the remote launch request', () => {
  it('carries a plan for the host to materialise - no d0, nothing secret-named, no laptop path', () => {
    const req = remoteLaunchRequest({
      id: 'conversation:5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13',
      cwd: '/home/emmaw/acme',
      cols: 120,
      rows: 40,
      initialCommand: 'claude',
      appVersion: '0.6.4',
      platform: 'linux',
    });
    expect(req.plan).toMatchObject({
      command: 'claude',
      adapter: 'claude',
      markerDriven: true,
      shellIntegration: true,
      agentTools: false,
      cwd: '/home/emmaw/acme',
      cols: 120,
      rows: 40,
    });
    expect(req.markerDriven).toBe(true);
    // The host types what it materialised - main types nothing.
    expect(req).not.toHaveProperty('typeWhenReady');
    for (const key of Object.keys(req.plan!.overlayEnv)) {
      expect(key).not.toMatch(/TOKEN|SECRET|KEY|PASS/i);
    }
    expect(JSON.stringify(req)).not.toContain(process.env.HOME ?? '/Users/');
  });

  it('asks the host for d0 with a flag only when its daemon runs the browser', () => {
    const req = remoteLaunchRequest({
      id: 'conversation:5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13',
      cwd: '/home/emmaw/acme',
      initialCommand: 'claude',
      appVersion: '0.6.4',
      platform: 'linux',
      agentTools: true,
    });
    expect(req.plan?.agentTools).toBe(true);
    // The token is the host's to make: nothing browser-shaped rides along.
    expect(JSON.stringify(req)).not.toMatch(/DOUBLE0_BROWSER|TOKEN/);
  });

  it('plans a wrapper command and a bare shell like a local launch would', () => {
    const wrapper = remoteLaunchRequest({
      id: 't1',
      cwd: null,
      initialCommand: 'claude-personal',
      shellIntegration: false,
      appVersion: '0.6.4',
      platform: 'linux',
    });
    expect(wrapper.plan).toMatchObject({
      adapter: 'wrapper',
      markerDriven: false,
      shellIntegration: false,
      cwd: '~',
    });
    const shell = remoteLaunchRequest({
      id: 't2',
      cwd: '/srv',
      appVersion: '0.6.4',
      platform: 'linux',
    });
    expect(shell.plan).toMatchObject({ command: null, adapter: null });
  });
});
