import { useEffect, useState } from 'react';
import { Check, KeyRound } from 'lucide-react';
import { Input } from '@renderer/components/ui/input';

/**
 * The OpenAI API key a Codex chat runs on (main/agent-chat/agent-keys.ts):
 * a ChatGPT login is not offered for it, so the chat uses a key - stored encrypted in main, never shown again.
 */
export function CodexKeyField() {
  const [stored, setStored] = useState<boolean | null>(null);
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void window.api?.chat
      ?.apiKeyStatus?.()
      .then((s) => setStored(!!s?.openai))
      .catch(() => setStored(false));
  }, []);

  async function save(value: string | null) {
    setSaving(true);
    setError(null);
    const res = await window.api?.chat?.setApiKey?.('openai', value);
    setSaving(false);
    if (res?.error) {
      setError(res.error);
      return;
    }
    setStored(value !== null);
    setKey('');
  }

  if (stored === null) return null;
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface px-3.5 py-3">
      <span className="flex items-center gap-1.5 text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
        <KeyRound className="size-3.5" /> OpenAI API key
        {stored && (
          <span className="flex items-center gap-1 font-normal text-success">
            <Check className="size-3.5" /> saved
          </span>
        )}
      </span>
      <p className="text-xs leading-relaxed text-foreground-muted">
        The Codex chat runs on your API key (OpenAI does not allow ChatGPT sign-in here). Codex in a
        terminal tab keeps using your own login. Stored encrypted on this machine.
      </p>
      {stored ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => void save(null)}
          className="w-fit text-xs text-foreground-muted underline-offset-2 hover:text-foreground hover:underline"
        >
          Remove the saved key
        </button>
      ) : (
        <div className="flex gap-2">
          <Input
            type="password"
            aria-label="OpenAI API key"
            placeholder="sk-…"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            className="font-mono"
          />
          <button
            type="button"
            disabled={saving || !key.trim()}
            onClick={() => void save(key)}
            className="shrink-0 rounded-md bg-primary px-3 text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-primary-foreground disabled:opacity-40"
          >
            Save
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
