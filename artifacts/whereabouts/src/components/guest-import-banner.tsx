import { useEffect, useState } from 'react';
import { ArrowRight, Loader2, Smartphone, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { importGuestCase, importGuestInvestigation, requestUploadUrl, type UploadUrlRequest } from '@workspace/api-client-react';
import { guestStorage } from '@/lib/guest/guest-mode';
import { moveGuestDataToAccount, type GuestImportResult } from '@/lib/guest/guest-import';

const DISMISS_KEY = 'whereabouts-guest-import-dismissed';

async function uploadToAccount(blob: Blob, name: string, contentType: string): Promise<string> {
  const target = await requestUploadUrl({ name: name.slice(0, 255) || 'upload', size: blob.size, contentType: contentType as UploadUrlRequest['contentType'] });
  const put = await fetch(target.uploadURL, { method: 'PUT', headers: { 'Content-Type': contentType }, body: blob });
  if (!put.ok) throw new Error(`"${name}" could not be uploaded. It is still saved on this device.`);
  return target.objectPath;
}

/**
 * Shown to signed-in users when this browser still holds work saved in guest mode.
 * Moving is always an explicit choice; on a shared computer the guest work may not be theirs.
 */
export function GuestImportBanner() {
  const client = useQueryClient();
  const [counts, setCounts] = useState<{ investigations: number; cases: number } | null>(null);
  const [dismissed, setDismissed] = useState(() => { try { return sessionStorage.getItem(DISMISS_KEY) === '1'; } catch { return false; } });
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<GuestImportResult | null>(null);

  const refresh = async () => {
    const state = await guestStorage().loadState().catch(() => null);
    setCounts(state ? { investigations: state.investigations.length, cases: state.cases.length } : null);
  };
  useEffect(() => { void refresh(); }, []);

  const remaining = counts ? counts.investigations + counts.cases : 0;
  if (dismissed || (!remaining && !result)) return null;

  const move = async () => {
    setResult(null);
    setProgress({ done: 0, total: remaining });
    try {
      const outcome = await moveGuestDataToAccount({
        storage: guestStorage(), upload: uploadToAccount,
        importInvestigation: (body) => importGuestInvestigation(body),
        importCase: (body) => importGuestCase(body),
        onProgress: (done, total) => setProgress({ done, total }),
      });
      setResult(outcome);
    } catch {
      setResult({ moved: 0, failed: [{ label: 'Guest work', error: 'This browser could not read the guest data. Nothing was changed.' }] });
    } finally {
      setProgress(null);
      await refresh();
      await client.invalidateQueries();
    }
  };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts = counts ? [counts.investigations && plural(counts.investigations, 'investigation'), counts.cases && plural(counts.cases, 'case')].filter(Boolean).join(' and ') : '';

  return <section className="mb-6 rounded-2xl border border-[#c9bfa9] bg-[#fbf9f3] p-4 md:p-5" aria-live="polite" data-testid="panel-guest-import">
    <div className="flex items-start gap-3">
      <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#e8e4d8] text-[#385e51]"><Smartphone size={16} /></span>
      <div className="min-w-0 flex-1">
        <p className="font-data text-[9px] uppercase tracking-[.18em] text-[#9c6d4e]">Saved as a guest on this device</p>
        {result && !remaining
          ? <p className="mt-1 text-sm text-[#263d36]" data-testid="text-guest-import-done">Moved {plural(result.moved, 'item')} into your account. They're no longer stored only on this device.</p>
          : <p className="mt-1 text-sm text-[#263d36]">This browser has {parts} from guest mode. Move them into your account to keep them with you on any device.</p>}
        {result && result.failed.length > 0 && <ul className="mt-2 space-y-1 text-xs text-[#9d5846]" role="alert">
          {result.moved > 0 && <li className="text-[#465c50]">Moved {plural(result.moved, 'item')}. These still need another try:</li>}
          {result.failed.map((item, i) => <li key={i}><span className="font-semibold">{item.label}:</span> {item.error}</li>)}
        </ul>}
        {remaining > 0 && <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" onClick={move} disabled={!!progress} data-testid="button-guest-import"
            className="inline-flex min-h-11 items-center gap-2 rounded-full bg-[#385e51] px-5 text-sm font-semibold text-[#f4f0e6] transition hover:bg-[#2e5044] disabled:opacity-60">
            {progress ? <><Loader2 size={15} className="animate-spin" />Moving {Math.min(progress.done + 1, progress.total)} of {progress.total}…</> : <>{result?.failed.length ? 'Try again' : 'Move to my account'}<ArrowRight size={15} /></>}
          </button>
          {!progress && <button type="button" data-testid="button-guest-import-later" className="inline-flex min-h-11 items-center px-3 text-sm font-semibold text-[#385e51]"
            onClick={() => { try { sessionStorage.setItem(DISMISS_KEY, '1'); } catch { /* storage unavailable */ } setDismissed(true); }}>Not now</button>}
        </div>}
      </div>
      {!remaining && <button type="button" aria-label="Close" onClick={() => setDismissed(true)} className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[#68796e] hover:bg-[#ebe9de]"><X size={16} /></button>}
    </div>
  </section>;
}
