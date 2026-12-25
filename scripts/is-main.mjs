/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain ESM
   build script, no type annotations; typed for consumers in is-main.d.mts */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether the module at `url` is the script Node was started with. Compared as
 * real paths: `file://${argv[1]}` never matches on Windows nor through a link
 * (macOS' /tmp), and a check that does not notice it was started passes without
 * having looked at anything.
 */
export function isMain(url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
