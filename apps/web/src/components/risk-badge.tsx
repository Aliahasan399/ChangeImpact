import { cn } from "@/lib/utils";

const TONES: Record<string, string> = {
  low: "bg-emerald-100 text-emerald-800 ring-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-200 dark:ring-emerald-700",
  medium:
    "bg-amber-100 text-amber-800 ring-amber-300 dark:bg-amber-900/40 dark:text-amber-200 dark:ring-amber-700",
  high: "bg-orange-100 text-orange-800 ring-orange-300 dark:bg-orange-900/40 dark:text-orange-200 dark:ring-orange-700",
  critical:
    "bg-red-100 text-red-800 ring-red-300 dark:bg-red-900/40 dark:text-red-200 dark:ring-red-700",
};

export function RiskBadge({
  band,
  score,
}: {
  band: string | null;
  score: number | null;
}) {
  if (band === null || score === null) {
    return <span className="text-zinc-500 dark:text-zinc-400">—</span>;
  }
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium capitalize ring-1 ring-inset",
        // Unknown bands (unreachable via validated data) stay neutral —
        // never fall back to the "low" tone and understate risk.
        TONES[band] ??
          "bg-zinc-100 text-zinc-700 ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700",
      )}
    >
      {band} · {score}
    </span>
  );
}
