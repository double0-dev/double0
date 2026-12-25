import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import { Input } from '@renderer/components/ui/input';
import { Label } from '@renderer/components/ui/label';
import { HOST_STATE_LABEL, useHostStatus } from '@renderer/lib/hosts/host-status';
import { requestHostLogin } from './login-request';
import { isWindows } from '@renderer/lib/settings/keyboard-shortcuts';
import { addHost, getHost, removeHost, validateHostDraft, type HostDraft } from './hosts-store';
import { Toggle } from '@renderer/routes/_app/-components/settings/settings-controls';
import { cn } from '@renderer/lib/utils';

/**
 * Add a server sessions may run on:
 * the same form from Settings › Hosts, Add project's "Run on" picker and New
 * Session's "Add a server…" link. Submitting stores the host and connects -
 * the first connect may need the login tab (password, passphrase, host key),
 * then the runtime is installed. Shared by the New project dialog and the
 * `_app` layout's dialogs, hence `components/hosts/` rather than one screen's folder.
 *
 * `variant: 'session'` ends with "Add a project on <label>" instead of closing:
 * a session runs on its project's host, so an open session never moves.
 */
export function AddHostDialog({
  open,
  onOpenChange,
  onConnected,
  variant = 'settings',
  onAddProject,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The host connected (Add project selects it in "Run on"). */
  onConnected?: (hostId: string) => void;
  variant?: 'settings' | 'project' | 'session';
  /** New Session's follow-up: open Add project on the new host. */
  onAddProject?: (hostId: string) => void;
}) {
  const [draft, setDraft] = useState<HostDraft>({ label: '', target: '', port: '' });
  const [useInstalledNode, setUseInstalledNode] = useState(false);
  const [forwardAgent, setForwardAgent] = useState(false);
  // Authentication: the user's own ssh setup (config + agent), or a private
  // key kept for this host only (main's host-keys.ts) - the key a VPS
  // provider was given, which this computer's ssh may not hold.
  const [auth, setAuth] = useState<'ssh' | 'key'>('ssh');
  const [keyText, setKeyText] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyNote, setKeyNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<Partial<Record<keyof HostDraft, string>>>({});
  const [hostId, setHostId] = useState<string | null>(null);
  const status = useHostStatus(hostId);
  const reported = useRef<string | null>(null);

  useEffect(() => {
    if (open) return;
    setDraft({ label: '', target: '', port: '' });
    setUseInstalledNode(false);
    setForwardAgent(false);
    setAuth('ssh');
    setKeyText('');
    setKeyError(null);
    setKeyNote(null);
    setSaving(false);
    setErrors({});
    setHostId(null);
    reported.current = null;
  }, [open]);

  const state = status?.state ?? (hostId ? 'connecting' : null);
  const connected = state === 'connected';

  useEffect(() => {
    if (!hostId || !status) return;
    // Main keeps one login tab per host across windows: shown here only when
    // no other window (main's own ask included) shows it already.
    if (status.state === 'needs-login') {
      void window.api?.hosts?.requestLogin?.(hostId).then((granted) => {
        if (granted) requestHostLogin(hostId);
      });
    }
    if (status.state === 'connected' && reported.current !== hostId) {
      reported.current = hostId;
      onConnected?.(hostId);
      if (variant !== 'session') onOpenChange(false);
    }
  }, [hostId, status, onConnected, onOpenChange, variant]);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (hostId || saving) return;
    const result = validateHostDraft(draft);
    const missingKey = auth === 'key' && !keyText.trim();
    setKeyError(missingKey ? 'Paste the private key, or choose its file' : null);
    if (!result.ok || missingKey) {
      setErrors(result.ok ? {} : result.errors);
      return;
    }
    setErrors({});
    const host = addHost({
      label: draft.label.trim(),
      target: result.target,
      port: result.port,
      forwardAgent,
      useInstalledNode,
    });
    if (auth === 'key') {
      // The key is checked and kept BEFORE the first connect, so that
      // connect already offers it. A refused key takes the host back out.
      setSaving(true);
      const saved = await window.api?.hosts?.setKey(host.id, keyText);
      setSaving(false);
      if (!saved?.ok) {
        removeHost(host.id);
        setKeyError(saved?.error ?? 'Could not keep the key');
        return;
      }
      setKeyText('');
      setKeyNote(
        saved.encrypted
          ? 'This key has a passphrase - ssh asks for it in a terminal when connecting.'
          : saved.fingerprint
            ? `Key ${saved.type ?? ''} ${saved.fingerprint}`.replace(/\s+/g, ' ')
            : null,
      );
    }
    setHostId(host.id);
    void window.api?.hosts?.connect(host.id);
  }

  async function pickKeyFile(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 16 * 1024) {
      setKeyError('That file is too big to be a private key');
      return;
    }
    setKeyText(await file.text());
    setKeyError(null);
  }

  const label = getHost(hostId)?.label ?? draft.label.trim();
  const field = (key: keyof HostDraft) => ({
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
      setDraft((d) => ({ ...d, [key]: e.target.value })),
    disabled: hostId !== null,
    'aria-invalid': errors[key] ? true : undefined,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(e) => void submit(e)} className="contents" noValidate>
          <DialogHeader>
            <DialogTitle>Add a server</DialogTitle>
            <DialogDescription>
              Sessions on a server keep running while this computer sleeps. double0 connects with
              your own ssh and installs its runtime in ~/.double0 there.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="host-label" className="text-xs">
                Name
              </Label>
              <Input id="host-label" autoFocus placeholder="Build box" {...field('label')} />
              {errors.label && <FieldError>{errors.label}</FieldError>}
            </div>
            <div className="flex gap-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Label htmlFor="host-target" className="text-xs">
                  ssh alias or user@host
                </Label>
                <Input
                  id="host-target"
                  className="font-mono"
                  placeholder="build-box"
                  {...field('target')}
                />
                {errors.target && <FieldError>{errors.target}</FieldError>}
              </div>
              <div className="flex w-24 flex-col gap-1.5">
                <Label htmlFor="host-port" className="text-xs">
                  Port
                </Label>
                <Input
                  id="host-port"
                  className="font-mono"
                  placeholder="22"
                  inputMode="numeric"
                  {...field('port')}
                />
                {errors.port && <FieldError>{errors.port}</FieldError>}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label id="host-auth-label" className="text-xs">
                Authentication
              </Label>
              <div role="radiogroup" aria-labelledby="host-auth-label" className="flex gap-1.5">
                {(
                  [
                    ['ssh', 'SSH'],
                    ['key', 'Private key'],
                  ] as const
                ).map(([value, text]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={auth === value}
                    disabled={hostId !== null}
                    onClick={() => setAuth(value)}
                    className={cn(
                      'rounded-md border px-2.5 py-1 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                      auth === value
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border text-foreground-muted hover:bg-muted',
                    )}
                  >
                    {text}
                  </button>
                ))}
              </div>
              {auth === 'ssh' ? (
                <p className="text-xs leading-relaxed text-foreground-subtle">
                  Your keys, ssh agent and ~/.ssh/config, as in a terminal.
                </p>
              ) : (
                <>
                  <textarea
                    aria-label="Private key"
                    className="h-24 w-full resize-none rounded-md border border-input bg-transparent px-2.5 py-2 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:outline-none disabled:opacity-50"
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    spellCheck={false}
                    autoComplete="off"
                    value={keyText}
                    disabled={hostId !== null || saving}
                    aria-invalid={keyError ? true : undefined}
                    onChange={(e) => {
                      setKeyText(e.target.value);
                      setKeyError(null);
                    }}
                  />
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={hostId !== null || saving}
                      onClick={() => fileInput.current?.click()}
                    >
                      Choose file…
                    </Button>
                    <input
                      ref={fileInput}
                      type="file"
                      className="hidden"
                      aria-hidden
                      tabIndex={-1}
                      onChange={(e) => void pickKeyFile(e)}
                    />
                    <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-subtle">
                      The key your server provider has. Kept on this computer for this server only.
                    </p>
                  </div>
                  {keyError && <FieldError>{keyError}</FieldError>}
                </>
              )}
              {keyNote && (
                <p className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                  {keyNote}
                </p>
              )}
            </div>
            <SwitchRow
              title="Use the server's own Node"
              description="Run double0's runtime on the Node installed there instead of the one it downloads."
              checked={useInstalledNode}
              disabled={hostId !== null}
              onChange={setUseInstalledNode}
            />
            <SwitchRow
              title="Forward SSH agent"
              description={
                isWindows
                  ? 'Not available on Windows yet: its ssh keeps keys in a named pipe, which ssh cannot forward to a server here.'
                  : "Lets git on the server use this computer's ssh keys, for pushing with your own credentials. While connected, any program of your account on the server could use them too."
              }
              checked={forwardAgent && !isWindows}
              disabled={hostId !== null || isWindows}
              onChange={setForwardAgent}
            />
          </div>

          {state && (
            <div role="status" data-testid="add-host-status" className="flex flex-col gap-1">
              <p className="flex items-center gap-2 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
                {(state === 'connecting' || state === 'installing') && (
                  <Loader2 className="size-3.5 animate-spin text-foreground-muted" />
                )}
                {connected ? `Connected to ${label}` : HOST_STATE_LABEL[state]}
                {state === 'installing' && ' the runtime'}
              </p>
              {state === 'needs-login' && (
                <p className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                  Sign in in the terminal that opened.
                </p>
              )}
              {status?.message && !connected && (
                <p className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                  {status.message}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost">
                {hostId ? 'Close' : 'Cancel'}
              </Button>
            </DialogClose>
            {connected && variant === 'session' && hostId ? (
              <Button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onAddProject?.(hostId);
                }}
              >
                Add a project on {label}
              </Button>
            ) : state === 'error' || state === 'unreachable' ? (
              <Button
                type="button"
                onClick={() => hostId && void window.api?.hosts?.connect(hostId)}
              >
                Try again
              </Button>
            ) : (
              <Button type="submit" disabled={hostId !== null || saving}>
                Add and connect
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FieldError({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive">
      {children}
    </p>
  );
}

function SwitchRow({
  title,
  description,
  checked,
  disabled,
  onChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
          {title}
        </p>
        <p className="text-xs leading-relaxed text-foreground-subtle">{description}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} label={title} disabled={disabled} />
    </div>
  );
}
