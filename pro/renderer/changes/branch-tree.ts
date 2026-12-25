// Turns a flat branch list into a folder tree by splitting ref names on '/':
// `feature/auth/login` becomes folder `feature` › folder `auth` › leaf `login`.
// Purely presentational - git never sees the folders (a "feature/x" ref is one
// branch named "feature/x"). Generic over the value a leaf carries: a GitBranch
// for LOCAL rows, a branch-name string for REMOTE rows. Pure + tested, same as
// the other lib/ helpers the changes UI leans on (git-graph, line-diff…).

export type BranchTreeLeaf<T> = {
  kind: 'leaf';
  /** Trailing path segment - what the row label shows. */
  segment: string;
  /** Full ref name (`feature/auth/login`) - the title + collapse-irrelevant. */
  path: string;
  value: T;
};

export type BranchTreeFolder<T> = {
  kind: 'folder';
  /** This folder's own segment (`auth` for `feature/auth`). */
  segment: string;
  /** Full path from the root (`feature/auth`) - the collapse-state key. */
  path: string;
  children: BranchTreeNode<T>[];
};

export type BranchTreeNode<T> = BranchTreeLeaf<T> | BranchTreeFolder<T>;

type Internal<T> =
  | BranchTreeLeaf<T>
  | { kind: 'folder'; segment: string; path: string; children: Map<string, Internal<T>> };

/**
 * Build the folder tree for `items`. Folders and leaves are interleaved and
 * sorted alphabetically by segment at every level (case-insensitive), so the
 * order reads like a file tree: `dev`, `feature/`, `main`.
 *
 * Git can't hold a ref that is both a leaf and a folder (a `feature` file and a
 * `feature/` dir collide), so collisions shouldn't occur; if they somehow do,
 * whichever shape is seen last for a segment wins.
 */
export function buildBranchTree<T>(items: { name: string; value: T }[]): BranchTreeNode<T>[] {
  const root = new Map<string, Internal<T>>();

  for (const { name, value } of items) {
    const segments = name.split('/').filter((s) => s.length > 0);
    if (segments.length === 0) continue;

    let children = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      const existing = children.get(segment);
      let folder: Extract<Internal<T>, { kind: 'folder' }>;
      if (existing && existing.kind === 'folder') {
        folder = existing;
      } else {
        folder = {
          kind: 'folder',
          segment,
          path: segments.slice(0, i + 1).join('/'),
          children: new Map(),
        };
        children.set(segment, folder);
      }
      children = folder.children;
    }

    const segment = segments[segments.length - 1];
    children.set(segment, { kind: 'leaf', segment, path: name, value });
  }

  return finalize(root);
}

function finalize<T>(children: Map<string, Internal<T>>): BranchTreeNode<T>[] {
  return [...children.values()]
    .map((node): BranchTreeNode<T> =>
      node.kind === 'leaf'
        ? node
        : {
            kind: 'folder',
            segment: node.segment,
            path: node.path,
            children: finalize(node.children),
          },
    )
    .sort((a, b) => a.segment.localeCompare(b.segment, undefined, { sensitivity: 'base' }));
}
