import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useRememberedRef, useRememberedScroll, useRememberedState } from './remembered';

/**
 * The Changes tool's views unmount whenever the tool closes (another rail tab
 * opens), and every one of them held its drafts, filters and scroll offsets in
 * plain component state - so coming back found them all reset. These hooks are
 * the memory that outlives the unmount.
 */

function Field({ k }: { k: string }) {
  const [value, setValue] = useRememberedState(k, '');
  return <input aria-label={k} value={value} onChange={(e) => setValue(e.target.value)} />;
}

describe('useRememberedState', () => {
  it('hands a remount what was last set', () => {
    const first = render(<Field k="acme summary" />);
    fireEvent.change(screen.getByLabelText('acme summary'), {
      target: { value: 'Add the drawer' },
    });
    first.unmount();

    render(<Field k="acme summary" />);
    expect(screen.getByLabelText('acme summary')).toHaveValue('Add the drawer');
  });

  it('keeps each key apart, and gives a key never set its initial value', () => {
    const first = render(<Field k="acme summary" />);
    fireEvent.change(screen.getByLabelText('acme summary'), {
      target: { value: 'Add the drawer' },
    });
    first.unmount();

    // Another checkout of the repo has its own draft.
    render(<Field k="acme-worktree summary" />);
    expect(screen.getByLabelText('acme-worktree summary')).toHaveValue('');
  });

  it('updates every mounted copy of a key', () => {
    // Session views stay mounted behind the visible one; a copy that kept its
    // own snapshot would show an old draft when its session comes back.
    render(
      <>
        <div data-testid="a">
          <Field k="acme summary" />
        </div>
        <div data-testid="b">
          <Field k="acme summary" />
        </div>
      </>,
    );
    const [a, b] = screen.getAllByLabelText('acme summary');
    fireEvent.change(a, { target: { value: 'Fix the pipeline' } });
    expect(b).toHaveValue('Fix the pipeline');
  });

  it('applies functional updates on the latest value', () => {
    const addRef: { current: ((n: number) => void) | null } = { current: null };
    function Counter({ addRef }: { addRef: { current: ((n: number) => void) | null } }) {
      const [items, setItems] = useRememberedState<number[]>('acme folded', []);
      addRef.current = (n) => setItems((prev) => [...prev, n]);
      return <p>{items.join(',')}</p>;
    }
    render(<Counter addRef={addRef} />);
    act(() => {
      addRef.current!(1);
      addRef.current!(2);
    });
    expect(screen.getByText('1,2')).toBeInTheDocument();
  });
});

describe('useRememberedRef', () => {
  it('keeps .current across a remount without rendering', () => {
    const seenRef: { current: { current: string | null } | null } = { current: null };
    function Holder({ seenRef }: { seenRef: { current: { current: string | null } | null } }) {
      seenRef.current = useRememberedRef<string | null>('acme fill', null);
      return null;
    }
    const first = render(<Holder seenRef={seenRef} />);
    seenRef.current!.current = 'Merge branch feature/acme';
    first.unmount();

    render(<Holder seenRef={seenRef} />);
    expect(seenRef.current!.current).toBe('Merge branch feature/acme');
  });
});

function List({ k, ready = true }: { k: string; ready?: boolean }) {
  const ref = useRememberedScroll<HTMLDivElement>(k, ready);
  return <div data-testid="list" ref={ref} />;
}

/** jsdom lays nothing out: give the list a box, as a visible one has. */
function scrollTo(el: HTMLElement, top: number): void {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: 300 });
  el.scrollTop = top;
  fireEvent.scroll(el);
}

describe('useRememberedScroll', () => {
  it('opens where it was left', () => {
    const first = render(<List k="acme files" />);
    scrollTo(screen.getByTestId('list'), 240);
    first.unmount();

    render(<List k="acme files" />);
    expect(screen.getByTestId('list').scrollTop).toBe(240);
  });

  it('waits for the content before applying the offset', () => {
    const first = render(<List k="acme files" />);
    scrollTo(screen.getByTestId('list'), 240);
    first.unmount();

    // Still loading: an offset set now would be clamped to an empty list.
    const second = render(<List k="acme files" ready={false} />);
    const list = screen.getByTestId('list');
    list.scrollTop = 0;
    second.rerender(<List k="acme files" ready />);
    expect(list.scrollTop).toBe(240);
  });

  it('starts another key at the top', () => {
    const view = render(<List k="acme files a1c0ffee" />);
    scrollTo(screen.getByTestId('list'), 240);
    view.rerender(<List k="acme files b2d0cafe" />);
    expect(screen.getByTestId('list').scrollTop).toBe(0);
  });

  it('ignores scrolls from a copy with no box', () => {
    // A hidden session view's copy: a clamp it fires as it hides must not
    // overwrite the offset the visible copy recorded.
    const first = render(<List k="acme files" />);
    const list = screen.getByTestId('list');
    scrollTo(list, 240);
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 0 });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    first.unmount();

    render(<List k="acme files" />);
    expect(screen.getByTestId('list').scrollTop).toBe(240);
  });
});
