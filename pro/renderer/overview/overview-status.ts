import type { OverviewStatus } from './overview';

/** The status dot's colour per Overview status - the sidebar's palette. */
export const OVERVIEW_DOT: Record<OverviewStatus, string> = {
  'needs-input': 'bg-warning',
  active: 'bg-success',
  finished: 'bg-info',
  idle: 'bg-foreground-subtle',
};
