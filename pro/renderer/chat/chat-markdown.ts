import { createElement, type ComponentPropsWithoutRef } from 'react';
import type { TextPartProps } from '@tanstack/ai-react/ui';
import { imageMime } from '@renderer/lib/image-files';
import { joinPath } from '@renderer/lib/utils';
import { ChatImage } from './chat-image';

type MarkdownComponents = NonNullable<TextPartProps['components']>;

/**
 * The file a chat reply's Markdown image points at, or null when the `<img>`
 * should load its `src` as is (a web or inline image) or there is no file to
 * read (not an image, a relative path with no folder to resolve it in).
 *
 * Agents attach screenshots as `![alt](/tmp/…/shot.png)` or relative to the
 * folder they run in. The page is `app://` (or the dev server), so the browser
 * reads such a path as one on the page's own origin and draws a broken image;
 * the CSP refuses `file:` anyway. The Markdown sanitizer has already dropped
 * every scheme but http(s) / mailto / tel (so `file://…` arrives empty) and
 * kept `/`, `./`, `../` and bare relative paths.
 */
export function localImagePath(src: string | undefined, cwd: string | null): string | null {
  if (!src) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('#')) return null;
  let path = src;
  // Agents write a space as `%20` (Markdown needs it); a lone `%` stays as is.
  try {
    path = decodeURIComponent(src);
  } catch {
    // not an escaped path
  }
  if (path.includes('\0')) return null;
  if (!path.startsWith('/')) {
    if (!cwd) return null;
    path = joinPath(cwd, path.replace(/^\.\//, ''));
  }
  return imageMime(path) ? path : null;
}

const componentsByCwd = new Map<string | null, MarkdownComponents>();

/**
 * The Markdown components of a reply in a chat run in `cwd`. One object per
 * folder for the window's life: a new `img` component per render would
 * remount every image (and read its file again) on each streamed chunk.
 */
export function chatMarkdownComponents(cwd: string | null): MarkdownComponents {
  let components = componentsByCwd.get(cwd);
  if (!components) {
    const img = (props: ComponentPropsWithoutRef<'img'>) =>
      createElement(ChatImage, { ...props, cwd });
    components = { img };
    componentsByCwd.set(cwd, components);
  }
  return components;
}
