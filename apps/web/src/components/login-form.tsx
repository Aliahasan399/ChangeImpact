"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";

export function LoginForm() {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-changeimpact-request": "1",
        },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) {
        setToken("");
        setError("The API rejected this token. Check it and try again.");
        return;
      }
      setToken("");
      // Hard navigation at the auth boundary: layout links prefetch
      // /runs before sign-in, and the router cache would replay that
      // unauthenticated redirect. A full load renders fresh with the
      // new session cookie.
      window.location.assign("/runs");
    } catch {
      setToken("");
      setError("Could not reach the server. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <div>
        <label htmlFor="token" className="mb-1 block text-sm font-medium">
          API token
        </label>
        <input
          id="token"
          name="token"
          type="password"
          autoComplete="off"
          required
          value={token}
          onChange={(event) => setToken(event.target.value)}
          className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          aria-describedby={error !== null ? "login-error token-hint" : "token-hint"}
          aria-invalid={error !== null || undefined}
        />
        <p id="token-hint" className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
          Create one locally with{" "}
          <code className="font-mono">changeimpact server token create --scopes …</code>.
          It is held only in server memory behind an HttpOnly cookie.
        </p>
      </div>
      {error !== null ? (
        <p id="login-error" role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={busy || token.length === 0}>
        {busy ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
