"use client";

import { useState } from "react";
import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";

export function LogoutButton() {
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        variant="ghost"
        onClick={async () => {
          setError(null);
          try {
            const res = await fetch("/api/auth/logout", {
              method: "POST",
              headers: { "x-changeimpact-request": "1" },
            });
            if (!res.ok) {
              // HttpOnly cookie cannot be cleared from JS; the server
              // session may still be alive — say so instead of faking
              // a sign-out.
              setError("Sign-out incomplete. Try again.");
              return;
            }
          } catch {
            setError("Sign-out incomplete. Try again.");
            return;
          }
          // Hard navigation: drops any cached authenticated RSC payloads.
          window.location.assign("/login");
        }}
      >
        <LogOut aria-hidden="true" className="h-4 w-4" />
        Sign out
      </Button>
      {error !== null ? (
        <span role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </span>
      ) : null}
    </span>
  );
}
