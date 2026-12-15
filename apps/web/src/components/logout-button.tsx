"use client";

import { useRouter } from "next/navigation";
import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";

export function LogoutButton() {
  const router = useRouter();
  return (
    <Button
      variant="ghost"
      onClick={async () => {
        await fetch("/api/auth/logout", {
          method: "POST",
          headers: { "x-changeimpact-request": "1" },
        }).catch(() => undefined);
        router.push("/login");
        router.refresh();
      }}
    >
      <LogOut aria-hidden="true" className="h-4 w-4" />
      Sign out
    </Button>
  );
}
