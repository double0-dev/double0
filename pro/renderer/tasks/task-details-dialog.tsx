import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, Plus, Sparkles, SquareArrowOutUpRight, Trash2 } from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Label } from '@renderer/components/ui/label';
import { SessionRootField } from '@renderer/components/session-root-field';
import { describeBranchChoice, describeWorktreeChoice, useInRepo } from './worktree';
import { GitOptionRow } from './git-option-row';
import { NameColorPopover } from './task-color-popover';
import { TaskImagesField, type StripItem } from './task-images-field';
import { useTasks, type NewTaskSeed } from './context';
import type { AgentSession } from '@renderer/lib/collections';
import { tasksCollection, type Task } from '../db/collections';
import { confirmAgentCardStart } from './agent-card';
import { AgentCardMark } from './agent-card-mark';
import { imagesFromDataTransfer } from '@renderer/lib/image-compress';
import { commitTaskImages, prepareImage, refOfPending, refOfStored, revokePending } from './images';
import type { PendingImage } from './images';
import type { TaskImageRef } from './image-refs';
import { alertDialog } from '@renderer/components/ui/confirm-dialog';
import { cn } from '@renderer/lib/utils';

const SESSION_LABEL: Record<AgentSession['status'], string> = {
  active: 'running',
  'needs-input': 'needs input',
  finished: 'finished',
  idle: 'idle',
  done: 'idle',
  archived: 'archived',
};

/**
 * The task details dialog - doubles as the create
 * dialog when opened from a New-task action: title, description, tag chips,
 * and (for a saved task) the linked-session card + archive/delete.
 */
export function TaskDetailsDialog({
  target,
  onClose,
}: {
  /** A task to edit, a seed to create with, or null (closed). */
  target: Task | NewTaskSeed | null;
  onClose: () => void;
}) {
  const isTask = target != null && 'id' in target;
  return (
    <Dialog open={target != null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[640px]">
        {target != null && (
          <TaskForm key={isTask ? (target as Task).id : 'new'} target={target} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function TaskForm({ target, onClose }: { target: Task | NewTaskSeed; onClose: () => void }) {
  const {
    projectPath,
    tags,
    tagIdsByTask,
    imagesByTask,
    sessionsById,
    addTask,
    updateTask,
    setTaskTags,
    archiveTask,
    deleteTask,
    addTag,
    deleteTag,
    createSessionFromTask,
    openTaskSession,
  } = useTasks();
  const task = 'id' in target ? target : null;
  const [title, setTitle] = useState(task?.title ?? '');
  const [description, setDescription] = useState(task?.description ?? '');
  const [tagIds, setTagIds] = useState<string[]>(task ? (tagIdsByTask.get(task.id) ?? []) : []);
  const [path, setPath] = useState<string | null>(task?.path ?? null);
  // Both off for a new task (decided 2026-09-29): the session runs in
  // the working folder on whatever is checked out there.
  const [worktree, setWorktree] = useState(task?.worktree ?? false);
  const [branch, setBranch] = useState(task?.branch ?? false);
  const session = task?.sessionId ? sessionsById.get(task.sessionId) : null;

  // The tick only means something when there's a repo under the working folder;
  // the probe follows the folder picker, so switching to a non-repo folder locks
  // the row rather than promising a worktree the launch can't deliver.
  const inRepo = useInRepo(path ?? projectPath);
  const choice = describeWorktreeChoice({ checked: worktree, inRepo, title, path, projectPath });
  const wantsWorktree = worktree && !choice.disabled;
  const branchChoice = describeBranchChoice({ checked: branch, inRepo, title });

  // Images follow the same commit-on-Save rule as every other field here:
  // additions are held in memory (already shrunk, so the thumbnail is what gets
  // stored) and removals are just ids until Save writes both to disk.
  const storedImages = task ? (imagesByTask.get(task.id) ?? []) : [];
  const [pending, setPending] = useState<PendingImage[]>([]);
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [shrinking, setShrinking] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  // Nested elements fire their own enter/leave, so the highlight is refcounted.
  const dragDepth = useRef(0);

  // Discard previews for anything never committed (Cancel, Escape, unmount).
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  useEffect(() => () => revokePending(pendingRef.current), []);

  const items: StripItem[] = [
    ...storedImages
      .filter((image) => !removedIds.includes(image.id))
      .map((image) => ({ kind: 'stored' as const, id: image.id, image })),
    ...pending.map((image) => ({ kind: 'pending' as const, id: image.id, image })),
  ];

  const addImages = useCallback(async (incoming: { blob: Blob; name: string }[]) => {
    if (incoming.length === 0) return;
    setShrinking(true);
    setImageError(null);
    const accepted: PendingImage[] = [];
    let firstError: string | null = null;
    for (const { blob, name } of incoming) {
      try {
        accepted.push(await prepareImage(blob, name));
      } catch (err) {
        // One bad file doesn't discard the rest of a multi-file drop.
        firstError ??= err instanceof Error ? err.message : 'That image couldn’t be added.';
      }
    }
    if (accepted.length) setPending((prev) => [...prev, ...accepted]);
    setImageError(firstError);
    setShrinking(false);
  }, []);

  const removeImage = (item: StripItem): void => {
    if (item.kind === 'stored') {
      setRemovedIds((prev) => [...prev, item.id]);
      return;
    }
    revokePending([item.image]);
    setPending((prev) => prev.filter((image) => image.id !== item.id));
  };

  /** Write the strip's edits for a task id (existing on Save, or a fresh one). */
  const commitImages = async (taskId: string): Promise<void> => {
    if (pending.length === 0 && removedIds.length === 0) return;
    const { failed } = await commitTaskImages(taskId, {
      added: pending,
      removed: storedImages.filter((image) => removedIds.includes(image.id)),
      existing: storedImages,
    });
    if (failed > 0) {
      await alertDialog({
        title: failed === 1 ? 'An image couldn’t be saved' : `${failed} images couldn’t be saved`,
        description: 'The task was saved, but writing the image files failed.',
      });
    }
  };

  /** What the strip will hold once Save lands - the list handed to a launch. */
  const imageRefs = (): TaskImageRef[] => [
    ...storedImages.filter((image) => !removedIds.includes(image.id)).map(refOfStored),
    ...pending.map(refOfPending),
  ];

  // A tag deleted while the dialog is open (right-click → Delete tag here, the
  // dock panel, another window) must also leave the local selection - a stale
  // id would try to link a nonexistent tag on save.
  useEffect(() => {
    setTagIds((prev) => {
      const next = prev.filter((id) => tags.some((t) => t.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [tags]);

  const toggleTag = (tagId: string): void => {
    setTagIds((prev) =>
      prev.includes(tagId) ? prev.filter((id) => id !== tagId) : [...prev, tagId],
    );
  };

  const save = (): void => {
    if (!title.trim()) return;
    if (task) {
      // `worktree` / `branch` are stored as the user set them, not as the
      // effective ticks: a
      // folder that isn't a repo today may be one tomorrow, and forcing the
      // preference to false here would quietly lose their choice.
      updateTask(task.id, { title, description, path, worktree, branch });
      setTaskTags(task.id, tagIds);
      void commitImages(task.id);
    } else {
      const id = addTask({
        title,
        description,
        tagIds,
        path,
        worktree,
        branch,
        columnId: (target as NewTaskSeed).columnId,
      });
      // Images need a task row to hang off, so a new task stores them only once
      // it actually exists (no board / no column ⇒ no task ⇒ nothing to store).
      if (id) void commitImages(id);
    }
    onClose();
  };

  const createSession = async (): Promise<void> => {
    if (!task || !title.trim()) return;
    // A card an agent added (`d0 tasks add`): ask with the text
    // that becomes the prompt BEFORE the save below makes it the user's -
    // the save would take it up silently otherwise.
    if ((tasksCollection.get(task.id) ?? task).addedBy) {
      if (!(await confirmAgentCardStart({ title, description }))) return;
    }
    // Persist the edits first so the session name/prompt match what's saved.
    updateTask(task.id, { title, description, path, worktree, branch });
    setTaskTags(task.id, tagIds);
    // Awaited: the launch copies these files into the new worktree, so they have
    // to be on disk before it starts - and the refs are passed explicitly
    // because the provider's live query can't have seen the inserts yet.
    const images = imageRefs();
    await commitImages(task.id);
    onClose();
    // `path`/`worktree` are passed explicitly alongside title/description: the
    // launch reads the working folder and the worktree choice off this object,
    // and the provider's live query can't have seen the update above yet.
    void createSessionFromTask(
      { ...task, title: title.trim(), description, path, worktree, branch },
      images,
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          {task ? 'Task details' : 'New task'}
          {task?.addedBy && <AgentCardMark />}
        </DialogTitle>
        <DialogDescription>
          {task
            ? task.number > 0
              ? `Local · #${task.number}`
              : 'Local task'
            : 'Added to the board as a local task.'}
        </DialogDescription>
      </DialogHeader>

      {/* Paste and drop are accepted anywhere in the body, not just on the strip
          - a screenshot is usually pasted straight after typing the description. */}
      <div
        className="flex flex-col gap-4"
        onPaste={(e) => {
          const found = imagesFromDataTransfer(e.clipboardData);
          if (found.length === 0) return; // plain text paste - leave it alone
          e.preventDefault();
          void addImages(found);
        }}
        onDragEnter={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          dragDepth.current += 1;
          setDropActive(true);
        }}
        onDragOver={(e) => {
          // Without this the drop never fires and the OS opens the file instead.
          if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDropActive(false);
        }}
        onDrop={(e) => {
          const found = imagesFromDataTransfer(e.dataTransfer);
          e.preventDefault();
          dragDepth.current = 0;
          setDropActive(false);
          void addImages(found);
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="task-title">Title</Label>
          <Input
            id="task-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="What needs doing?"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter') save();
            }}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="task-description">Description</Label>
          <textarea
            id="task-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Details, context, acceptance criteria - prefills the agent prompt when a session is created."
            // The description is the field that actually feeds the agent, so it
            // gets the room: everything else in the dialog stays compact.
            rows={6}
            className="min-h-[150px] resize-none rounded-md border border-border bg-input px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Tags</Label>
          <div className="flex flex-wrap items-center gap-1.5">
            {tags.map((tag) => {
              const selected = tagIds.includes(tag.id);
              return (
                <ContextMenu key={tag.id}>
                  <ContextMenuTrigger asChild>
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleTag(tag.id)}
                      style={
                        selected
                          ? {
                              backgroundColor: `${tag.color}20`,
                              borderColor: tag.color,
                              color: tag.color,
                            }
                          : undefined
                      }
                      className={cn(
                        'flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] transition-colors',
                        selected
                          ? 'font-semibold'
                          : 'border-border bg-input text-foreground-muted hover:text-foreground',
                      )}
                    >
                      <span
                        className="size-[7px] rounded-full"
                        style={{ backgroundColor: tag.color }}
                      />
                      {tag.name}
                    </button>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-40 bg-surface-elevated">
                    <ContextMenuItem
                      variant="destructive"
                      // Deferred so the menu releases its pointer-events lock before
                      // the confirm dialog opens (see radix-menu-confirmdialog-freeze).
                      onSelect={() => setTimeout(() => void deleteTag(tag.id), 0)}
                    >
                      <Trash2 />
                      Delete tag
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
            <NameColorPopover
              placeholder="Tag name"
              usedColors={tags.map((t) => t.color)}
              // A tag created here is meant for THIS task - select it right
              // away instead of leaving the fresh chip unpicked.
              onCreate={(name, color) => {
                const tag = addTag(name, color);
                if (tag) setTagIds((prev) => [...prev, tag.id]);
              }}
            >
              <button
                type="button"
                className="flex items-center gap-1 rounded-full border border-border px-2.5 py-1 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle transition-colors hover:text-foreground"
              >
                <Plus className="size-3" />
                new tag
              </button>
            </NameColorPopover>
          </div>
        </div>

        <TaskImagesField
          items={items}
          dropActive={dropActive}
          busy={shrinking}
          error={imageError}
          onPick={(files) =>
            void addImages(Array.from(files ?? []).map((file) => ({ blob: file, name: file.name })))
          }
          onRemove={removeImage}
        />

        <SessionRootField
          label="Working folder"
          hint="where the session runs · defaults to the project"
          projectPath={projectPath}
          value={path}
          onChange={setPath}
        />

        {/* Where the session runs is the folder above; THIS is how it runs
            there - isolated on its own worktree + branch, or straight in the
            folder, optionally on a new branch. A worktree always brings its own
            branch, so the branch tick only shows while the worktree is off. */}
        <div className="flex flex-col gap-3.5">
          <GitOptionRow
            label="Create a git worktree for the session"
            checked={worktree}
            choice={choice}
            onCheckedChange={setWorktree}
          />
          {!wantsWorktree && (
            <GitOptionRow
              label="Create a branch for the session"
              checked={branch}
              choice={branchChoice}
              onCheckedChange={setBranch}
            />
          )}
        </div>

        {task && (
          <div className="flex items-center gap-2.5 rounded-lg bg-surface px-3.5 py-3">
            <Sparkles className="size-3.5 shrink-0 text-primary" />
            {session ? (
              <>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate font-mono text-[length:calc(11.5px*var(--ui-font-scale,1))] font-medium text-primary">
                    {session.agent || 'Session'} · {SESSION_LABEL[session.status]}
                  </span>
                  <span className="truncate font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-muted">
                    {session.label}
                  </span>
                </div>
                <Button variant="outline" size="xs" onClick={() => openTaskSession(task)}>
                  <SquareArrowOutUpRight className="size-[13px]" />
                  Open session
                </Button>
              </>
            ) : (
              <>
                <span className="min-w-0 flex-1 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                  No session yet - run an agent on this task.
                </span>
                <Button variant="outline" size="xs" onClick={() => void createSession()}>
                  <Sparkles className="size-[13px]" />
                  Create session
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      <DialogFooter className="items-center">
        {task && (
          <div className="flex flex-1 items-center gap-1">
            <Button
              variant="ghost"
              size="xs"
              className="text-foreground-muted"
              onClick={() => {
                archiveTask(task.id);
                onClose();
              }}
            >
              <Archive className="size-[13px]" />
              Archive
            </Button>
            <Button
              variant="ghost"
              size="xs"
              className="text-destructive hover:text-destructive"
              onClick={() => {
                deleteTask(task.id);
                onClose();
              }}
            >
              <Trash2 className="size-[13px]" />
              Delete
            </Button>
          </div>
        )}
        <Button variant="outline" size="xs" onClick={onClose}>
          Cancel
        </Button>
        <Button size="xs" disabled={!title.trim()} onClick={save}>
          Save
        </Button>
      </DialogFooter>
    </>
  );
}
