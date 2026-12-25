import { useEffect } from 'react';
import { Outlet, createFileRoute, redirect, useParams } from '@tanstack/react-router';
import { LOCAL_USER } from '@renderer/lib/local-user';
import { observeAutoNaming } from '@renderer/lib/session/auto-name';
import { useProjectAccent } from '@renderer/lib/settings/use-project-accent';
import { getProjectScope, scopedRedirect } from '@renderer/lib/workspace/project-scope';
import { AppSurfaces } from '@renderer/routes/_app/-components/app-surfaces';

export const Route = createFileRoute('/_app')({
  // There is no account: every row is owned by LOCAL_OWNER, and `user` is that
  // local identity.
  //
  // A project window (lib/workspace/project-scope.ts) never leaves its
  // project: the no-project workspace and other projects' workspaces both
  // land back on its own.
  beforeLoad: ({ location }) => {
    const scoped = scopedRedirect(location.pathname);
    if (scoped) throw redirect(scoped);
    return { user: LOCAL_USER };
  },
  component: AppLayout,
});

function AppLayout() {
  const { user } = Route.useRouteContext();
  // Auto-named sessions (launched without a name) follow their conversation
  // terminal's title reports; each window watches the shells it owns.
  useEffect(() => observeAutoNaming(), []);
  // The open project's color is the accent; a project window always shows its own.
  const params = useParams({ strict: false }) as { projectId?: string; sessionId?: string };
  useProjectAccent({
    projectId: getProjectScope()?.projectId ?? params.projectId,
    sessionId: params.sessionId,
  });
  return (
    <>
      <Outlet />
      <AppSurfaces user={user} />
    </>
  );
}
