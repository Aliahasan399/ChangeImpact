export default function GraphLoading() {
  return (
    <div aria-busy="true" className="space-y-4">
      <p className="text-2xl font-semibold tracking-tight text-zinc-600 dark:text-zinc-400">Evidence graph</p>
      <div className="h-24 animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800" />
      <div className="h-[480px] animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800" />
      <span className="sr-only" role="status">Loading graph…</span>
    </div>
  );
}
