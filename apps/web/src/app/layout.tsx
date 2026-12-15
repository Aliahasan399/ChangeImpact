import type { ReactNode } from "react";
import Link from "next/link";
import { LogoutButton } from "@/components/logout-button";
import { requireSession } from "@/lib/api-server";
import "./globals.css";

export const metadata = {
  title: "ChangeImpact Dashboard",
  description: "Evidence-backed change impact analysis",
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const session = await requireSession();
  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-50 font-sans text-zinc-900 antialiased dark:bg-zinc-950 dark:text-zinc-50">
        <header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3">
            <Link href="/runs" className="text-base font-semibold tracking-tight">
              ChangeImpact
            </Link>
            <nav aria-label="Primary" className="flex items-center gap-4 text-sm">
              <Link
                href="/runs"
                className="text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white"
              >
                Runs
              </Link>
              <Link
                href="/settings"
                className="text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white"
              >
                Settings
              </Link>
            </nav>
            <div className="ml-auto">
              {session !== null ? <LogoutButton /> : null}
            </div>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-6">{children}</main>
      </body>
    </html>
  );
}
