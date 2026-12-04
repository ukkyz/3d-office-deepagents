"use client";

import { useState, type FormEvent } from "react";

export default function ConsoleLogin({ authConfigured }: { authConfigured: boolean }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
        cache: "no-store",
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || body?.ok === false) {
        throw new Error(body?.error || `Sign in failed (HTTP ${res.status})`);
      }
      window.location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ maxWidth: 420, margin: "64px auto", padding: "0 16px" }}>
      <div className="card" data-testid="console-login-card">
        <h1 style={{ marginTop: 0 }}>Office Console Sign In</h1>
        <p className="muted small">
          Operator or viewer credentials are required to access runs, gates, traces, and provider configuration.
        </p>
        {!authConfigured && (
          <div className="notice warn" data-testid="auth-not-configured">
            Authentication is not configured. Set <code className="mono">DEEPAGENTS_ADMIN_USER</code> and{" "}
            <code className="mono">DEEPAGENTS_ADMIN_PASSWORD_HASH</code> in your environment.
          </div>
        )}
        {error && (
          <div className="notice bad" data-testid="login-error">
            {error}
          </div>
        )}
        <form onSubmit={submit}>
          <label htmlFor="login-username">Username</label>
          <input
            id="login-username"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            data-testid="login-username"
          />
          <label htmlFor="login-password">Password</label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            data-testid="login-password"
          />
          <div className="row gap" style={{ marginTop: 14 }}>
            <button type="submit" className="primary" disabled={busy || !authConfigured} data-testid="login-submit">
              {busy ? "Signing in…" : "Sign in"}
            </button>
            <a className="badge" href="/">
              ← 3D office demo
            </a>
          </div>
        </form>
      </div>
    </div>
  );
}
