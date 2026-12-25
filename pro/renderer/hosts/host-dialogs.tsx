import { AgentSignInHost } from './agent-sign-in-dialog';
import { HostLoginHost } from './host-login-dialog';

/** The app-level host dialogs: a host's ssh login tab and an agent's sign-in. */
export function AppHostDialogs() {
  return (
    <>
      <HostLoginHost />
      <AgentSignInHost />
    </>
  );
}
