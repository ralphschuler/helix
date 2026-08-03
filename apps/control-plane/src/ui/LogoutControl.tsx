import { useState } from 'react';

const csrfCookieName = 'helix_csrf';
const csrfHeaderName = 'x-csrf-token';

export function LogoutControl(): React.ReactElement {
  const [status, setStatus] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleLogout(): Promise<void> {
    setSubmitting(true);
    setStatus('Signing out…');

    try {
      const response = await submitBrowserLogout();

      if (!response.ok && !response.redirected) {
        setStatus(`Sign out failed: ${response.status}`);
        setSubmitting(false);
        return;
      }

      if (typeof window !== 'undefined') {
        window.location.assign('/login');
      }
    } catch {
      setStatus('Sign out failed. Check the connection and try again.');
      setSubmitting(false);
    }
  }

  return (
    <div className="logout-control">
      <button
        className="secondary-button"
        type="button"
        disabled={submitting}
        onClick={() => void handleLogout()}
      >
        {submitting ? 'Signing out…' : 'Sign out'}
      </button>
      {status.length === 0 ? null : <span className="sr-only" role="status">{status}</span>}
    </div>
  );
}

export function submitBrowserLogout(): Promise<Response> {
  return fetch('/auth/logout', {
    credentials: 'same-origin',
    headers: {
      [csrfHeaderName]: readCookieValue(csrfCookieName) ?? '',
    },
    method: 'POST',
  });
}

function readCookieValue(name: string): string | null {
  const cookieSource = typeof document === 'undefined' ? '' : document.cookie;

  for (const part of cookieSource.split(';')) {
    const [rawName, ...rawValue] = part.split('=');

    if (rawName?.trim() === name) {
      return rawValue.join('=').trim();
    }
  }

  return null;
}
