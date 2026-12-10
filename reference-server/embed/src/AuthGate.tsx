import { useCallback, useEffect, useRef, useState } from 'react';

export type WidgetCredential = { key: string; source: 'session' | 'user-key' };

export const REMEMBERED_KEY_STORAGE = 'ozwell.widget.userKey';

/**
 * Shown only when the embedding page supplies no key. Offers email sign-in
 * (one-time code) or entry of the user's own agent/parent key.
 */
export function AuthGate({ apiOrigin, autoFocus = false, onAuthenticated, allowUserKey = true }: {
  apiOrigin: string;
  autoFocus?: boolean;
  onAuthenticated: (credential: WidgetCredential) => void;
  /** Desktop key sign-in preserves the original key through its separate native flow. */
  allowUserKey?: boolean;
}) {
  const [mode, setMode] = useState<'email' | 'key'>('email');
  const [email, setEmail] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [ownKey, setOwnKey] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [appleEnabled, setAppleEnabled] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const popupCleanup = useRef<() => void>(() => {});
  const gateRef = useRef<HTMLDivElement>(null);
  const focusFrameRef = useRef<number | null>(null);

  // Sign-in methods arrive asynchronously, so the selected field can mount
  // after WidgetApp's initial focus request. A stable ref runs on field changes,
  // rather than every keystroke or unrelated authentication state update.
  const focusSelectedInput = useCallback((input: HTMLInputElement | null) => {
    if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current);
    focusFrameRef.current = null;
    if (!autoFocus || !input) return;
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      if (!input.isConnected || input.disabled) return;
      const active = document.activeElement;
      const selectedTab = gateRef.current?.contains(active) &&
        active?.matches('[role="tab"][aria-selected="true"]');
      // A late response must respect focus the user has moved elsewhere.
      if (active && active !== document.body && active !== document.documentElement &&
          active !== input && !selectedTab) return;
      input.focus();
    });
  }, [autoFocus]);

  useEffect(() => () => popupCleanup.current(), []);
  useEffect(() => () => {
    if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current);
  }, []);

  // Only offer Google when the server has credentials configured.
  useEffect(() => {
    let cancelled = false;
    fetch(`${apiOrigin}/auth/methods`)
      .then((response) => {
        if (!response.ok) throw new Error('Sign-in methods unavailable');
        return response.json();
      })
      .then((methods) => {
        if (!cancelled) {
          setGoogleEnabled(!!methods?.google);
          setAppleEnabled(!!methods?.apple);
          setEmailEnabled(!!methods?.email_otp);
          if (!methods?.email_otp && allowUserKey) setMode('key');
        }
      })
      .catch(() => { if (!cancelled) { if (allowUserKey) setMode('key'); else setError('Sign-in methods are unavailable. Try again shortly.'); } });
    return () => { cancelled = true; };
  }, [apiOrigin, allowUserKey]);

  /**
   * Google refuses to render its consent screen in an iframe, so sign-in runs
   * in a popup that posts the session token back to this window.
   */
  function signInWithProvider(provider: 'google' | 'apple') {
    popupCleanup.current();
    setError(null);
    const popup = window.open(
      `${apiOrigin}/auth/oidc/${provider}/start`,
      `ozwell-${provider}-signin`,
      'width=480,height=640,menubar=no,toolbar=no'
    );
    if (!popup) {
      setError('Popup blocked. Allow popups for this site, or use email sign-in.');
      return;
    }

    setBusy(true);
    function onMessage(event: MessageEvent) {
      if (event.origin !== new URL(apiOrigin).origin || event.source !== popup) return;
      const data = event.data as { source?: string; session_token?: string; error?: string };
      if (data?.source !== 'ozwell-auth') return;
      window.removeEventListener('message', onMessage);
      clearInterval(closedTimer);
      setBusy(false);
      if (data.session_token) {
        onAuthenticated({ key: data.session_token, source: 'session' });
      } else {
        setError(data.error
          ? `Sign-in failed (${data.error}).`
          : 'Sign-in failed: the sign-in window returned no session. Please try again.');
      }
    }
    window.addEventListener('message', onMessage);

    // If the user closes the popup without finishing, stop waiting.
    const closedTimer = setInterval(() => {
      if (!popup.closed) return;
      clearInterval(closedTimer);
      window.removeEventListener('message', onMessage);
      setBusy(false);
    }, 500);
    popupCleanup.current = () => {
      clearInterval(closedTimer);
      window.removeEventListener('message', onMessage);
      popup.close();
    };
  }

  async function post(path: string, body: unknown) {
    const response = await fetch(`${apiOrigin}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(payload?.error?.message || payload?.message || `Request failed (${response.status})`);
    }
    return payload;
  }

  async function requestCode() {
    setBusy(true);
    setError(null);
    try {
      const { challenge_id } = await post('/auth/otp/request', { email });
      setChallengeId(challenge_id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode() {
    setBusy(true);
    setError(null);
    try {
      const { session_token } = await post('/auth/otp/verify', { challenge_id: challengeId, code });
      onAuthenticated({ key: session_token, source: 'session' });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function useOwnKey() {
    if (busy) return;
    const trimmed = ownKey.trim();
    if (!trimmed.startsWith('agnt_key-') && !trimmed.startsWith('ozw_')) {
      setError('Enter an agent key (agnt_key-...) or parent key (ozw_...)');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${apiOrigin}/v1/keys/validate`, {
        headers: { Authorization: `Bearer ${trimmed}` },
      });
      if (response.status === 401 || response.status === 403) {
        throw new Error('This key is not accepted by this Ozwell server. Use a key created on the same deployment.');
      }
      if (!response.ok) throw new Error('Could not verify the key. Please try again shortly.');
      if (remember) {
        try { localStorage.setItem(REMEMBERED_KEY_STORAGE, trimmed); } catch { /* storage blocked */ }
      } else {
        try { localStorage.removeItem(REMEMBERED_KEY_STORAGE); } catch { /* storage blocked */ }
      }
      onAuthenticated({ key: trimmed, source: 'user-key' });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ozwell-auth-gate" ref={gateRef}>
      <div className="ozwell-auth-card">
        <h2 className="ozwell-auth-title">Sign in to Ozwell</h2>
        <p className="ozwell-auth-subtitle">{allowUserKey ? 'Use your email, or bring your own Ozwell key.' : 'Choose how to sign in to your Ozwell account.'}</p>

        {(googleEnabled || appleEnabled) && (
          <>
            <div className="ozwell-auth-providers">
              {googleEnabled && (
                <button
                  type="button"
                  className="ozwell-auth-google-button"
                  onClick={() => signInWithProvider('google')}
                  disabled={busy}
                >
                  Continue with Google
                </button>
              )}
              {appleEnabled && (
                <button type="button" className="ozwell-auth-google-button"
                  onClick={() => signInWithProvider('apple')} disabled={busy}>
                  Continue with Apple
                </button>
              )}
            </div>
            <div className="ozwell-auth-divider"><span>or</span></div>
          </>
        )}

        {allowUserKey && <div className="ozwell-auth-tabs" role="tablist">
          {emailEnabled && (
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'email'}
            className={`ozwell-auth-tab${mode === 'email' ? ' is-active' : ''}`}
            onClick={() => { setMode('email'); setError(null); }}
          >
            Email sign-in
          </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'key'}
            className={`ozwell-auth-tab${mode === 'key' ? ' is-active' : ''}`}
            onClick={() => { setMode('key'); setError(null); }}
          >
            Use my key
          </button>
        </div>}

        {mode === 'email' && emailEnabled && (challengeId === null ? (
          <div className="ozwell-auth-fields">
            <input
              ref={focusSelectedInput}
              className="ozwell-auth-input"
              type="email"
              aria-label="Email address"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && email) void requestCode(); }}
            />
            <button
              type="button"
              className="ozwell-auth-primary"
              onClick={() => void requestCode()}
              disabled={busy || !email}
            >
              {busy ? 'Sending...' : 'Send code'}
            </button>
          </div>
        ) : (
          <div className="ozwell-auth-fields">
            <p className="ozwell-auth-hint">We sent a 6-digit code to {email}.</p>
            <input
              ref={focusSelectedInput}
              className="ozwell-auth-input"
              inputMode="numeric"
              aria-label="One-time code"
              autoComplete="one-time-code"
              placeholder="123456"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(event) => { if (event.key === 'Enter' && code.length === 6) void verifyCode(); }}
            />
            <button
              type="button"
              className="ozwell-auth-primary"
              onClick={() => void verifyCode()}
              disabled={busy || code.length !== 6}
            >
              {busy ? 'Verifying...' : 'Verify'}
            </button>
            <button
              type="button"
              className="ozwell-auth-link"
              onClick={() => { setChallengeId(null); setCode(''); setError(null); }}
            >
              Use a different email
            </button>
          </div>
        ))}

        {allowUserKey && mode === 'key' && (
          <div className="ozwell-auth-fields">
            <input
              ref={focusSelectedInput}
              className="ozwell-auth-input"
              type="password"
              aria-label="Ozwell API key"
              placeholder="agnt_key-... or ozw_..."
              value={ownKey}
              onChange={(event) => setOwnKey(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && ownKey.trim()) useOwnKey(); }}
            />
            <label className="ozwell-auth-checkbox">
              <input
                type="checkbox"
                checked={remember}
                onChange={(event) => setRemember(event.target.checked)}
              />
              Remember on this device
            </label>
            <p className="ozwell-auth-warning">
              Only remember your key on a trusted personal device — it is stored in this browser.
            </p>
            <button
              type="button"
              className="ozwell-auth-primary"
              onClick={useOwnKey}
              disabled={busy || !ownKey.trim()}
            >
              {busy ? 'Verifying...' : 'Use key'}
            </button>
          </div>
        )}

        {error && <p className="ozwell-auth-error">{error}</p>}
      </div>
    </div>
  );
}
