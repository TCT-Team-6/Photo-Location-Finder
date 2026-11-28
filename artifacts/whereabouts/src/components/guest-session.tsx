import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Show, useAuth } from '@clerk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'wouter';
import { endGuestSession, guestSessionFlag, startGuestSession } from '@/lib/guest/guest-mode';

type GuestSession = {
  isGuest: boolean;
  start: () => Promise<void>;
  exit: (options?: { deleteData?: boolean }) => Promise<void>;
};
const Context = createContext<GuestSession | null>(null);

export function useGuestSession(): GuestSession {
  const value = useContext(Context);
  if (!value) throw new Error('Guest session provider missing');
  return value;
}

/** Restores a guest session after reload before any page requests data. */
export function GuestSessionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [isGuest, setIsGuest] = useState(false);
  const [ready, setReady] = useState(() => !guestSessionFlag());
  useEffect(() => {
    if (!guestSessionFlag()) return;
    startGuestSession().then(() => setIsGuest(true)).catch(() => endGuestSession()).finally(() => setReady(true));
  }, []);
  const start = useCallback(async () => {
    await startGuestSession();
    client.clear();
    setIsGuest(true);
  }, [client]);
  const exit = useCallback(async (options?: { deleteData?: boolean }) => {
    await endGuestSession(options);
    client.clear();
    setIsGuest(false);
  }, [client]);
  if (!ready) return <div className="grid min-h-[100dvh] place-items-center font-data text-[10px] uppercase tracking-[.18em] text-[#718078]" role="status">Opening guest notebook…</div>;
  return <Context.Provider value={{ isGuest, start, exit }}>{children}</Context.Provider>;
}

/** Content for anyone with a workspace: signed-in users and guests. */
export function SignedInOrGuest({ children }: { children: ReactNode }) {
  const { isGuest } = useGuestSession();
  // Wait for Clerk even for guests: it must read sign-in hand-off parameters from the URL
  // before any guest redirect replaces it, or signing in from guest mode silently fails.
  const { isLoaded } = useAuth();
  if (isGuest) return isLoaded ? <>{children}</> : null;
  return <Show when="signed-in">{children}</Show>;
}

/** Content for visitors who have neither signed in nor started as a guest. */
export function SignedOutVisitor({ children }: { children: ReactNode }) {
  const { isGuest } = useGuestSession();
  return isGuest ? null : <Show when="signed-out">{children}</Show>;
}

/** Starts a guest workspace saved in this browser only, then opens the overview. */
export function StartAsGuestButton({ className, testId, children = 'Start as guest' }: { className?: string; testId: string; children?: ReactNode }) {
  const { start } = useGuestSession();
  const [, navigate] = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <span className="inline-flex flex-col items-start">
    <button type="button" disabled={busy} className={className} data-testid={testId} title="Use every feature without an account. Your work is saved in this browser on this device only."
      onClick={async () => {
        setBusy(true); setError('');
        try { await start(); navigate('/user-portal'); }
        catch (cause) { setError(cause instanceof Error ? cause.message : 'Guest mode could not start in this browser.'); }
        finally { setBusy(false); }
      }}>{busy ? 'Opening…' : children}</button>
    {error && <span role="alert" className="mt-1 max-w-[240px] text-[11px] text-[#a23e34]">{error}</span>}
  </span>;
}
