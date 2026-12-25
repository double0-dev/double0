import { useCallback, useMemo, useState } from 'react';
import { useFileIndex } from '@renderer/lib/search/use-search';
import { mentionableFiles } from './composer-menus';

/**
 * The files the composer's `@` offers for a conversation in `cwd`: the
 * project file index (the one Search Everywhere reads), asked only once an
 * `@` is typed (`want`), relative to the conversation's folder. Null while
 * not wanted, or with no folder known (an ACP chat).
 */
export function useMentionFiles(cwd: string | null): {
  files: string[] | null;
  want: () => void;
} {
  const [wanted, setWanted] = useState(false);
  const index = useFileIndex(wanted && cwd !== null);
  const files = useMemo(
    () =>
      wanted && cwd
        ? mentionableFiles(
            cwd,
            index.files.map((f) => f.path),
          )
        : null,
    [wanted, cwd, index.files],
  );
  const want = useCallback(() => setWanted(true), []);
  return { files, want };
}
