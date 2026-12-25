import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ChevronDown, FolderGit2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { useGitOptional } from '@renderer/lib/git/context';
import { GIT_REPO_TOOL, useRepoChoiceContext, type ChildRepo } from '@renderer/lib/git/repo-choice';
import { CLEAN_REPO_STATE, repoGitState, repoStateLabel, type RepoGitState } from './repo-state';
import type { RepoTool } from '@renderer/lib/extension/types';

/**
 * The repo row under the Changes and Pipelines dock heads in a folder-of-repos
 * view: which child checkout `tool`
 * shows, and a menu to switch. Each tool lists only the repos its Settings ›
 * Integrations ticks allow and keeps its own pick. Renders nothing when the
 * view's folder is a repo itself, or no repo qualifies.
 *
 * The Changes picker also says what each repo has not handed over yet:
 * a green count of uncommitted files and
 * a green ↑N of commits not pushed, the rail's Changes tab colour. The picked
 * repo reads the live status the Changes tool already keeps; the others are
 * read once each time the menu opens.
 */
export function RepoPicker({ tool }: { tool: RepoTool }) {
  const { repos, selected, select, reload } = useRepoChoiceContext(tool);
  const git = useGitOptional();
  const marks = tool === GIT_REPO_TOOL;
  const [states, setStates] = useState<Record<string, RepoGitState>>({});
  const readId = useRef(0);
  useEffect(
    () => () => {
      readId.current++;
    },
    [],
  );
  if (repos.length === 0) return null;
  const current = repos.find((r) => r.path === selected) ?? null;
  const liveState = marks && git ? repoGitState(git.status) : CLEAN_REPO_STATE;
  const stateOf = (repo: ChildRepo): RepoGitState =>
    repo.path === selected ? liveState : (states[repo.path] ?? CLEAN_REPO_STATE);

  const readStates = () => {
    const id = ++readId.current;
    const others = repos.filter((r) => r.path !== selected);
    void Promise.all(
      others.map(async (repo) => {
        const res = await window.api.git.status(repo.path).catch(() => null);
        return [repo.path, repoGitState(res?.status)] as const;
      }),
    ).then((entries) => {
      // A later open (or an unmount) supersedes this read.
      if (id === readId.current) setStates(Object.fromEntries(entries));
    });
  };

  return (
    <div className="shrink-0 border-b border-border px-3 py-2">
      <DropdownMenu
        onOpenChange={(open) => {
          // Re-list on open: a stack cloned since shows up without a restart.
          if (!open) return;
          reload();
          if (marks) readStates();
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Repository"
            title={current?.path}
            className="flex w-full items-center gap-1.5 rounded-md border border-border bg-input px-2 py-[5px] text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <FolderGit2 className="size-3 shrink-0 text-foreground-muted" />
            <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-foreground">
              {current?.name ?? 'Choose a repository'}
            </span>
            {current && <RepoStateMarks state={{ ...liveState, files: 0 }} />}
            <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              {repos.length} {repos.length === 1 ? 'repo' : 'repos'}
            </span>
            <ChevronDown className="size-3 shrink-0 text-foreground-muted" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-(--radix-dropdown-menu-trigger-width) min-w-[180px]"
        >
          <DropdownMenuLabel className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            REPOSITORIES
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup value={selected ?? ''} onValueChange={select}>
            {repos.map((repo) => {
              const state = marks ? stateOf(repo) : CLEAN_REPO_STATE;
              const label = repoStateLabel(state);
              return (
                <DropdownMenuRadioItem
                  key={repo.path}
                  value={repo.path}
                  title={repo.path}
                  aria-label={label ? `${repo.name}, ${label}` : repo.name}
                  className="font-mono text-[length:calc(11.5px*var(--ui-font-scale,1))]"
                >
                  <span className="min-w-0 flex-1 truncate">{repo.name}</span>
                  <RepoStateMarks state={state} />
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * A repo's trailing marks: `● 7` (uncommitted files, green) and `↑2` (commits
 * not pushed, the same green). Nothing when the repo is in sync. A menu item speaks the
 * same words after the repo name (`api, 7 changed files · 2 commits not
 * pushed`).
 */
function RepoStateMarks({ state }: { state: RepoGitState }) {
  const label = repoStateLabel(state);
  if (!label) return null;
  return (
    <span
      aria-label={label}
      title={label}
      className="flex shrink-0 items-center gap-2 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold"
    >
      {state.files > 0 && (
        <span className="flex items-center gap-[3px] text-primary" data-repo-files="">
          <span className="size-[5px] rounded-full bg-current" />
          {state.files}
        </span>
      )}
      {state.unpushed > 0 && (
        <span className="flex items-center gap-0.5 text-primary" data-repo-unpushed="">
          <ArrowUp className="size-2.5" />
          {state.unpushed}
        </span>
      )}
    </span>
  );
}
