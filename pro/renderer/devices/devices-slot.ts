import { Smartphone } from 'lucide-react';
import type { ExtensionTabKind } from '@renderer/lib/extension/types';
import { DeviceLayer } from './device-layer';
import { DEVICE_TAB_KIND } from './device-kind';

/**
 * The device tab: an iOS simulator or
 * an Android device in a pane, for the user and for agents (`d0 device`).
 */
export const deviceTabKind: ExtensionTabKind = {
  kind: DEVICE_TAB_KIND,
  label: 'Device',
  icon: Smartphone,
  Layer: DeviceLayer,
};
