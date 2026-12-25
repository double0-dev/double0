import { describe, expect, it } from 'vitest';
import { buildBranchTree, type BranchTreeNode } from './branch-tree';

/** Names → tree of `value: name`, so assertions can read the names back. */
function tree(...names: string[]): BranchTreeNode<string>[] {
  return buildBranchTree(names.map((name) => ({ name, value: name })));
}

/** Compact shape for assertions: leaf = `segment`, folder = `segment/[...]`. */
function shape(nodes: BranchTreeNode<string>[]): unknown {
  return nodes.map((n) => (n.kind === 'leaf' ? n.segment : { [n.segment]: shape(n.children) }));
}

describe('buildBranchTree', () => {
  it('keeps un-nested branches as leaves, alphabetised', () => {
    expect(shape(tree('main', 'dev'))).toEqual(['dev', 'main']);
  });

  it('groups a slashed branch under a folder, leaf keeps only its segment', () => {
    const [folder] = tree('feature/git-graph');
    expect(folder).toMatchObject({ kind: 'folder', segment: 'feature', path: 'feature' });
    expect(shape(tree('feature/git-graph'))).toEqual([{ feature: ['git-graph'] }]);
  });

  it('collects several branches under one folder', () => {
    expect(shape(tree('feature/git-graph', 'feature/diff-split'))).toEqual([
      { feature: ['diff-split', 'git-graph'] },
    ]);
  });

  it('nests arbitrarily deep', () => {
    expect(shape(tree('feature/auth/login'))).toEqual([{ feature: [{ auth: ['login'] }] }]);
  });

  it('interleaves folders and leaves in one alphabetical order', () => {
    expect(shape(tree('main', 'feature/x', 'dev'))).toEqual(['dev', { feature: ['x'] }, 'main']);
  });

  it('records the full path on folders and the original name on leaves', () => {
    const [folder] = tree('feature/auth/login') as [
      Extract<BranchTreeNode<string>, { kind: 'folder' }>,
    ];
    const auth = folder.children[0] as Extract<BranchTreeNode<string>, { kind: 'folder' }>;
    const login = auth.children[0];
    expect(auth.path).toBe('feature/auth');
    expect(login).toMatchObject({
      kind: 'leaf',
      segment: 'login',
      path: 'feature/auth/login',
      value: 'feature/auth/login',
    });
  });

  it('preserves each leaf value', () => {
    const built = buildBranchTree([
      { name: 'feature/x', value: { id: 1 } },
      { name: 'main', value: { id: 2 } },
    ]);
    const folder = built[0] as Extract<(typeof built)[number], { kind: 'folder' }>;
    expect(folder.children[0]).toMatchObject({ value: { id: 1 } });
    expect(built[1]).toMatchObject({ value: { id: 2 } });
  });

  it('ignores empty segments from stray slashes', () => {
    expect(shape(tree('feature/'))).toEqual(['feature']);
    expect(shape(tree(''))).toEqual([]);
  });
});
