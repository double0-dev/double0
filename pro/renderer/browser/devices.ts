// Device sizes a browser tab can emulate. Pure.

export type DevicePreset = {
  id: string;
  label: string;
  width: number;
  height: number;
  /** Device pixel ratio. */
  scale: number;
  /** Touch, mobile viewport rules. */
  mobile: boolean;
  icon: 'smartphone' | 'tablet' | 'laptop' | 'monitor';
};

export const DEVICE_PRESETS: readonly DevicePreset[] = [
  {
    id: 'mobile-s',
    label: 'Mobile S',
    width: 320,
    height: 568,
    scale: 2,
    mobile: true,
    icon: 'smartphone',
  },
  {
    id: 'mobile-l',
    label: 'Mobile L',
    width: 425,
    height: 812,
    scale: 3,
    mobile: true,
    icon: 'smartphone',
  },
  {
    id: 'iphone-15',
    label: 'iPhone 15',
    width: 393,
    height: 852,
    scale: 3,
    mobile: true,
    icon: 'smartphone',
  },
  {
    id: 'pixel-8',
    label: 'Pixel 8',
    width: 412,
    height: 915,
    scale: 2.625,
    mobile: true,
    icon: 'smartphone',
  },
  { id: 'ipad', label: 'iPad', width: 820, height: 1180, scale: 2, mobile: true, icon: 'tablet' },
  {
    id: 'laptop',
    label: 'Laptop',
    width: 1280,
    height: 800,
    scale: 2,
    mobile: false,
    icon: 'laptop',
  },
  {
    id: 'desktop',
    label: 'Desktop',
    width: 1440,
    height: 900,
    scale: 1,
    mobile: false,
    icon: 'monitor',
  },
];

export function devicePreset(id: string | null | undefined): DevicePreset | null {
  return DEVICE_PRESETS.find((d) => d.id === id) ?? null;
}

/** Room around the emulated screen and for the size readout under it. */
const STAGE_PAD = 24;
const READOUT = 28;

export type DeviceFit = {
  /** Displayed (scaled) size of the screen in the pane, CSS px. */
  width: number;
  height: number;
  /** Scale of the emulated screen, (0, 1]. */
  zoom: number;
};

/**
 * Fit a device into the space a pane leaves under the toolbar: never scaled
 * up, scaled down to the larger of the two overflows, `rotated` swapping its
 * sides.
 */
export function fitDevice(
  device: Pick<DevicePreset, 'width' | 'height'>,
  stage: { width: number; height: number },
  rotated = false,
): DeviceFit {
  const w = rotated ? device.height : device.width;
  const h = rotated ? device.width : device.height;
  const availW = Math.max(1, stage.width - STAGE_PAD * 2);
  const availH = Math.max(1, stage.height - STAGE_PAD * 2 - READOUT);
  const zoom = Math.max(0.05, Math.min(1, availW / w, availH / h));
  // Rounded down so the screen never spills a pixel past the stage.
  const z = Math.floor(zoom * 100) / 100;
  return { width: Math.floor(w * z), height: Math.floor(h * z), zoom: z };
}
