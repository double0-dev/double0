import { beforeEach, describe, expect, it, vi } from 'vitest';

const { projects } = vi.hoisted(() => ({
  projects: [] as {
    id: string;
    name: string;
    path: string;
    hostId: string | null;
    linkedProjectId?: string | null;
  }[],
}));
vi.mock('@renderer/lib/collections', () => ({
  projectsCollection: {
    get toArray() {
      return projects;
    },
    insert: (row: {
      id: string;
      name: string;
      path: string;
      hostId: string | null;
      linkedProjectId?: string | null;
    }) => {
      projects.push(row);
    },
    get: (id: string) => projects.find((p) => p.id === id),
    update: (id: string, change: (draft: { linkedProjectId?: string | null }) => void) => {
      const row = projects.find((p) => p.id === id);
      if (row) change(row);
    },
  },
}));
vi.mock('./hosts-store', () => ({
  getHost: (id: string) => (id === 'h1' ? { id, label: 'build-box' } : null),
}));

import { addHostProject, hostProjectAt, plainProjectName, tildePath } from './host-projects';

/** A host folder added as a project there (Run on's found clone, a clone, "Add a folder"). */
describe('host projects', () => {
  beforeEach(() => {
    projects.length = 0;
  });

  it('shows a host path under its home as ~', () => {
    expect(tildePath('/home/emmaw/src/acme', '/home/emmaw')).toBe('~/src/acme');
    expect(tildePath('/home/emmaw', '/home/emmaw/')).toBe('~');
    expect(tildePath('/home/emmawx/acme', '/home/emmaw')).toBe('/home/emmawx/acme');
    expect(tildePath('/srv/acme', null)).toBe('/srv/acme');
  });

  it('adds the folder as a project on the host, named after it', () => {
    const r = addHostProject('h1', '/home/emmaw/src/production-pipeline');
    expect(r).toEqual({ projectId: expect.any(String) });
    expect(projects).toEqual([
      expect.objectContaining({
        name: 'production-pipeline',
        path: '/home/emmaw/src/production-pipeline',
        hostId: 'h1',
      }),
    ]);
  });

  it('answers the project a folder already is there, never a second row', () => {
    projects.push({ id: 'p1', name: 'acme', path: '/home/emmaw/acme', hostId: 'h1' });
    expect(addHostProject('h1', '/home/emmaw/acme/')).toEqual({ projectId: 'p1' });
    expect(projects).toHaveLength(1);
  });

  it('names a plain terminal project after the host for its home, else after the folder', () => {
    expect(plainProjectName('build-box', '/root', '/root')).toBe('build-box');
    expect(plainProjectName('build-box', '/home/emmaw/', '/home/emmaw')).toBe('build-box');
    expect(plainProjectName('build-box', '/srv/acme', '/home/emmaw')).toBe('acme');
    expect(plainProjectName('build-box', '/srv/acme', null)).toBe('acme');
  });

  it('takes the given name for a new project, and keeps an existing one under its own', () => {
    expect(addHostProject('h1', '/root', { name: 'build-box' })).toEqual({
      projectId: expect.any(String),
    });
    expect(projects).toEqual([expect.objectContaining({ name: 'build-box', path: '/root' })]);
    expect(hostProjectAt('h1', '/root/')).toEqual({
      id: projects[0].id,
      name: 'build-box',
      linkedProjectId: null,
    });
    expect(hostProjectAt('h2', '/root')).toBeNull();
    projects.push({ id: 'p3', name: 'acme', path: '/srv/acme', hostId: 'h1' });
    expect(addHostProject('h1', '/srv/acme', { name: 'something-else' })).toEqual({
      projectId: 'p3',
    });
    expect(projects.find((p) => p.id === 'p3')?.name).toBe('acme');
  });

  it('links a host project to the project of this machine it serves - never re-links one', () => {
    const LOCAL = '7f0b1f9e-4c1d-4f55-9c8e-1d7b3a6e2f10';
    const OTHER = '2a6c8d4e-9b3f-4e1a-8c7d-5f2e1b0a9c33';
    addHostProject('h1', '/home/emmaw/src/acme', { linkedTo: LOCAL });
    expect(projects[0]).toMatchObject({ path: '/home/emmaw/src/acme', linkedProjectId: LOCAL });
    // Reused by another project: it keeps the one it serves.
    addHostProject('h1', '/home/emmaw/src/acme', { linkedTo: OTHER });
    expect(projects[0].linkedProjectId).toBe(LOCAL);
    // A host project made by hand (no link) is linked when Run on reuses it.
    projects.push({ id: 'p9', name: 'tools', path: '/srv/tools', hostId: 'h1' });
    addHostProject('h1', '/srv/tools', { linkedTo: OTHER });
    expect(projects.find((p) => p.id === 'p9')?.linkedProjectId).toBe(OTHER);
  });

  it("refuses a folder in or around another machine's project", () => {
    projects.push({ id: 'p2', name: 'acme', path: '/home/emmaw/acme', hostId: 'h2' });
    expect(addHostProject('h1', '/home/emmaw/acme/api')).toEqual({
      error: expect.stringMatching(/belongs to/),
    });
    expect(projects).toHaveLength(1);
  });
});
