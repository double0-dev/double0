import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, ExternalLink, LogIn } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import { disposePooledTerminal } from '@renderer/lib/terminal/pool';
import {
  clearAgentSignIn,
  useAgentSignInRequest,
  type AgentSignInRequest,
} from './agent-sign-in-request';
import { useHosts } from './hosts-store';
import { features } from './features';
import { TerminalView } from '@renderer/routes/_app/-components/workspace/terminal-view';
import {
  kindAction,
  latestSignInUrl,
  signInAgent,
  type AgentAction,
  type AgentAuth,
  type AgentAuthRow,
  type SignInAgentId,
  type VettedSignInUrl,
} from '../../main/hosts/agent-sign-in';

/** The terminal's newest output kept for finding the sign-in page. */
const TAIL_CHARS = 16 * 1024;
/** How often the host is asked again while an install or a sign-in is under way. */
const RECHECK_MS = 5000;

/** Mounted once in the `_app` layout, beside the ssh login dialog. */
export function AgentSignInHost() {
  const request = useAgentSignInRequest();
  if (!features.remoteSessions || !request) return null;
  return <AgentSignInDialog key={request.ptyId} request={request} />;
}

/**
 * A host's agent CLIs in one terminal on the host:
 * the vendor's own installer and the
 * CLI's own login run there, so the binary and the credentials stay there.
 * The buttons name an agent and an action; main types the table's command.
 * The page a login prints is offered only when it is on that agent's origins
 * (main checks again before opening it, and forwards a `localhost` callback
 * port for the length of the sign-in).
 */
export function AgentSignInDialog({ request }: { request: AgentSignInRequest }) {
  const { hostId, kind, ptyId } = request;
  const host = useHosts().find((h) => h.id === hostId);
  const hostLabel = host?.label ?? 'the server';
  const start = kindAction(kind);
  // The agent whose login runs in the terminal now (its pages may open), and
  // the one being installed (the host is asked until it appears).
  const [current, setCurrent] = useState<SignInAgentId | null>(
    start?.action === 'login' ? start.agent : null,
  );
  const [installing, setInstalling] = useState<SignInAgentId | null>(null);
  const [rows, setRows] = useState<AgentAuthRow[] | null>(null);
  const [ready, setReady] = useState(false);
  const [page, setPage] = useState<VettedSignInUrl | null>(null);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const live = useRef(true);
  const tail = useRef('');
  const currentRef = useRef(current);
  currentRef.current = current;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    return window.api?.terminal?.onActivity(ptyId, (data) => {
      // The first output is the shell's prompt: the buttons may type now
      // (typed earlier, a login bash shows the line twice - CLAUDE.md).
      setReady(true);
      tail.current = (tail.current + data).slice(-TAIL_CHARS);
      const agent = currentRef.current;
      const found = agent ? latestSignInUrl(agent, tail.current) : null;
      if (found) setPage((prev) => (prev?.url === found.url ? prev : found));
    });
  }, [ptyId]);

  const check = useCallback(async (): Promise<void> => {
    setChecking(true);
    const r = await window.api?.hosts?.agentAuth?.(hostId);
    if (!live.current) return;
    setChecking(false);
    if (r && !('error' in r)) setRows(r.agents);
  }, [hostId]);

  useEffect(() => {
    void check();
  }, [check]);

  const authOf = (id: SignInAgentId | null): AgentAuth | null =>
    rows?.find((r) => r.id === id)?.auth ?? null;
  const currentAuth = authOf(current);
  const installed = installing !== null && (authOf(installing)?.state ?? 'missing') !== 'missing';

  // While an install runs, or once the sign-in page was opened, the host is
  // asked again until the install shows up / the CLI says signed in.
  const waiting =
    (installing !== null && !installed) || (opened && currentAuth?.state !== 'signed-in');
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void check(), RECHECK_MS);
    return () => clearInterval(timer);
  }, [waiting, check]);

  const close = (): void => {
    // Ends what still runs there, and with it any callback forward.
    disposePooledTerminal(ptyId);
    clearAgentSignIn();
  };

  async function run(agent: SignInAgentId, action: AgentAction): Promise<void> {
    setError(null);
    const r = await window.api?.hosts?.signInAction?.(ptyId, agent, action);
    if (!r) return;
    if ('error' in r) {
      setError(r.error);
      return;
    }
    if (action === 'login') {
      // A new login: only its pages, printed from now on.
      tail.current = '';
      setPage(null);
      setOpened(false);
      setCurrent(agent);
    } else {
      setInstalling(agent);
    }
  }

  async function openPage(): Promise<void> {
    if (!page) return;
    setError(null);
    const r = await window.api?.hosts?.signInOpen?.(ptyId, page.url);
    if (!r) return;
    if ('error' in r) setError(r.error);
    else setOpened(true);
  }

  const startAgent = start ? signInAgent(start.agent) : null;
  const title = startAgent
    ? `Sign in to ${startAgent.label} on ${hostLabel}`
    : `Agents on ${hostLabel}`;
  const currentAgent = current ? signInAgent(current) : null;

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      {/* No fractional translate: a canvas placed by one blurs (CLAUDE.md). */}
      <DialogContent className="left-0 right-0 top-[12vh] mx-auto max-w-[720px] translate-x-0 translate-y-0">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            A terminal on {hostLabel}. Install runs the CLI&apos;s own installer there; Sign in runs
            its own login, and its login stays on {hostLabel}. If the browser shows a code, paste it
            here.
          </DialogDescription>
        </DialogHeader>
        <AgentButtons rows={rows} ready={ready} onRun={(a, action) => void run(a, action)} />
        <div className="h-[280px] overflow-hidden rounded-md border border-border bg-background p-1">
          <TerminalView ptyId={ptyId} cwd={null} className="size-full" />
        </div>
        {currentAgent && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={!page}
              onClick={() => void openPage()}
              title={page ? page.url : 'Waiting for the sign-in page'}
            >
              <ExternalLink className="size-3.5" />
              {page ? `Open sign-in page (${new URL(page.origin).host})` : 'Open sign-in page'}
            </Button>
            <Button variant="outline" size="sm" disabled={checking} onClick={() => void check()}>
              {checking ? 'Checking…' : 'Check again'}
            </Button>
            <span data-testid="agent-sign-in-state" className="text-xs text-foreground-subtle">
              {authText(currentAgent.label, currentAuth)}
              {page?.callbackPort != null && currentAuth?.state !== 'signed-in'
                ? ` Port ${page.callbackPort} is forwarded to ${hostLabel} while you sign in.`
                : ''}
            </span>
          </div>
        )}
        {installing && (
          <p data-testid="agent-install-state" className="text-xs text-foreground-subtle">
            {installed
              ? `${signInAgent(installing)?.label} is installed on ${hostLabel}.`
              : `Installing ${signInAgent(installing)?.label} - follow the terminal.`}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs leading-relaxed text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <Button
            variant={currentAuth?.state === 'signed-in' || installed ? 'default' : 'ghost'}
            size="sm"
            onClick={close}
          >
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** One button per known CLI: Install while missing, else Sign in. */
function AgentButtons({
  rows,
  ready,
  onRun,
}: {
  rows: AgentAuthRow[] | null;
  ready: boolean;
  onRun: (agent: SignInAgentId, action: AgentAction) => void;
}) {
  if (!rows) return null;
  return (
    <div data-testid="agent-buttons" className="flex flex-wrap gap-1.5">
      {rows.map((r) => {
        const missing = r.auth.state === 'missing';
        return (
          <Button
            key={r.id}
            variant="outline"
            size="sm"
            disabled={!ready}
            title={ready ? undefined : 'Waiting for the terminal'}
            onClick={() => onRun(r.id, missing ? 'install' : 'login')}
          >
            {missing ? <Download className="size-3.5" /> : <LogIn className="size-3.5" />}
            {missing ? `Install ${r.label}` : `Sign in to ${r.label}`}
          </Button>
        );
      })}
    </div>
  );
}

function authText(label: string, auth: AgentAuth | null): string {
  if (!auth) return '';
  switch (auth.state) {
    case 'signed-in':
      return auth.detail ? `${label}: signed in as ${auth.detail}.` : `${label}: signed in.`;
    case 'signed-out':
      return `${label}: not signed in yet.`;
    case 'missing':
      return `${label} is not installed on this server.`;
    case 'unknown':
      return `${label}: couldn't read the sign-in state - check the terminal.`;
  }
}
