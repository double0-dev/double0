import { useEffect, useState } from 'react';
import type { DeviceInfoWire } from '../../preload/devices';

export type DeviceList = {
  list: DeviceInfoWire[];
  loaded: boolean;
  /** Why a platform cannot be used here (no Xcode, no Android SDK). */
  unavailable: { platform: 'ios' | 'android'; reason: string }[];
  refresh(): void;
};

/** Every simulator, emulator and phone, refreshed when main says the list changed. */
export function useDeviceList(): DeviceList {
  const api = window.api?.devices;
  const [list, setList] = useState<DeviceInfoWire[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [unavailable, setUnavailable] = useState<DeviceList['unavailable']>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!api) return;
    let live = true;
    void api.list().then((r) => {
      if (!live) return;
      setList('devices' in r ? r.devices : []);
      setLoaded(true);
    });
    void api.availability().then((r) => {
      if (!live || 'error' in r) return;
      setUnavailable(
        (['ios', 'android'] as const)
          .filter((p) => r[p] && !r[p].ok && r[p].reason)
          .map((p) => ({ platform: p, reason: r[p].reason as string })),
      );
    });
    return () => {
      live = false;
    };
  }, [api, tick]);
  useEffect(() => api?.onChanged(() => setTick((t) => t + 1)), [api]);
  return { list, loaded, unavailable, refresh: () => setTick((t) => t + 1) };
}
