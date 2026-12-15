"use client";

import { Button } from "@/components/ui/button";

export default function RunDetailError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div
      role="alert"
      className="rounded-md border border-red-300 bg-red-50 px-4 py-6 text-center text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
    >
      <p className="font-medium">Something went wrong loading this run.</p>
      <p className="mt-1 text-red-600 dark:text-red-300">
        Check that the API is running, then try again.
      </p>
      <Button variant="outline" className="mt-4" onClick={() => reset()}>
        Retry
      </Button>
    </div>
  );
}
