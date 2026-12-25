import { provisionalTitle } from '@renderer/lib/url';
import { forwardedAddress } from './servers';
import { getHost } from '../hosts/hosts-store';

/** A host's label (Settings › Hosts), or null for one this window does not know. */
export const hostLabelOf = (hostId: string): string | null => getHost(hostId)?.label ?? null;

/**
 * A browser tab's name before its page names itself: a forwarded server's
 * `build-box:5173` (never the local `127.0.0.1:<port>` it loads
 * from), else `localhost:5173` or the file name.
 */
export function browserTabTitle(url: string): string {
  return forwardedAddress(url, hostLabelOf) ?? provisionalTitle(url);
}
