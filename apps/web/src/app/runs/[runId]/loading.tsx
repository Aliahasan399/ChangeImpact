export default function RunDetailLoading() {
  return (
    <div aria-busy="true" className="space-y-4">
      <p className="text-2xl font-semibold tracking-tight text-zinc-600 dark:text-zinc-400">
        Run summary
      </p>
      <div className="h-40 animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800" />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((index) => (
          <div
            key={index}
            className="h-24 animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800"
          />
        ))}
      </div>
      <span className="sr-only" role="status">
        Loading run…
      </span>
    </div>
  );
}
