import { useCallback, useEffect, useState } from 'react';

type KeepAwakeBridge = {
  get(): Promise<boolean>;
  set(on: boolean): Promise<boolean>;
  onChanged(cb: (on: boolean) => void): () => void;
};

const bridge = (): KeepAwakeBridge | undefined =>
  (window.api as { keepAwake?: KeepAwakeBridge } | undefined)?.keepAwake;

/**
 * The app-wide keep-awake switch (main/keep-awake.ts). Main holds the state;
 * every window follows its `changed` push, so a toggle in one window shows in
 * all of them. `available` is false without the bridge (a test, the browser
 * drive) - the header then shows no button.
 */
export function useKeepAwake(): { on: boolean; available: boolean; toggle(): void } {
  const [on, setOn] = useState(false);
  const available = !!bridge();

  useEffect(() => {
    const api = bridge();
    if (!api) return;
    let live = true;
    void api.get().then((value) => {
      if (live && typeof value === 'boolean') setOn(value);
    });
    const off = api.onChanged((value) => setOn(value));
    return () => {
      live = false;
      off();
    };
  }, []);

  const toggle = useCallback(() => {
    const api = bridge();
    if (!api) return;
    void api.set(!on).then((value) => {
      if (typeof value === 'boolean') setOn(value);
    });
  }, [on]);

  return { on, available, toggle };
}
