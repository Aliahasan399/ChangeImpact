"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

interface ProgressState {
  stage: string | null;
  stageIndex: number | null;
  stageCount: number | null;
  closed: boolean;
}

/**
 * Live SSE progress for queued/running runs (ADR-033): consumes the
 * proxied event stream (session cookie auth), shows the latest stage,
 * and refreshes server data on the terminal `done` event. EventSource
 * reconnects automatically and resends Last-Event-ID through the proxy.
 */
export function LiveRunProgress({
  runId,
  initialStatus,
}: {
  runId: string;
  initialStatus: "queued" | "running";
}) {
  const router = useRouter();
  const [progress, setProgress] = useState<ProgressState>({
    stage: null,
    stageIndex: null,
    stageCount: null,
    closed: false,
  });
  const doneRef = useRef(false);
  const [terminalSeen, setTerminalSeen] = useState(false);

  useEffect(() => {
    const source = new EventSource(
      `/api/analyses/${encodeURIComponent(runId)}/events`,
    );
    const onEvent = (kind: string) => (event: Event) => {
      let data: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(
          (event as MessageEvent<string>).data,
        );
        data =
          parsed !== null && typeof parsed === "object"
            ? (parsed as Record<string, unknown>)
            : {};
      } catch {
        data = {};
      }
      const stage = typeof data["stage"] === "string" ? data["stage"] : null;
      const stageIndex =
        typeof data["stageIndex"] === "number" ? data["stageIndex"] : null;
      const stageCount =
        typeof data["stageCount"] === "number" ? data["stageCount"] : null;
      setProgress((prev) => ({
        stage: stage ?? prev.stage,
        stageIndex: stageIndex ?? prev.stageIndex,
        stageCount: stageCount ?? prev.stageCount,
        closed: prev.closed,
      }));
      if (kind === "done" && !doneRef.current) {
        doneRef.current = true;
        setTerminalSeen(true);
        source.close();
        router.refresh();
      }
      if (kind === "error") {
        const code = typeof data["code"] === "string" ? data["code"] : null;
        if (code === "events-expired") {
          source.close();
          setTerminalSeen(true);
          setProgress((prev) => ({ ...prev, closed: true }));
        } else if (code !== null && !doneRef.current) {
          // Terminal analysis failure (named event WITH a code): refresh
          // so the page shows the failed state instead of spinning
          // forever (MEDIUM-2). Data-less connection errors fire this
          // same listener with code===null and must fall through to
          // native EventSource reconnect — never close the source.
          doneRef.current = true;
          setTerminalSeen(true);
          source.close();
          router.refresh();
        }
      }
    };
    const handlers: Array<[string, (event: Event) => void]> = [
      ["stage", onEvent("stage")],
      ["progress", onEvent("progress")],
      ["done", onEvent("done")],
      ["error", onEvent("error")],
    ];
    for (const [name, handler] of handlers) {
      source.addEventListener(name, handler);
    }
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED && !doneRef.current) {
        setProgress((prev) => ({ ...prev, closed: true }));
      }
    };
    return () => {
      source.close();
    };
  }, [runId, router]);

  // The server emits the terminal event BEFORE persisting the terminal
  // transition (so replay never loses it), so a single refresh on `done`
  // can race a still-running snapshot. After a terminal signal, retry a
  // bounded few refreshes to catch the persisted transition; SSE alone
  // covers the running phase (no unconditional polling).
  useEffect(() => {
    if (!terminalSeen) return;
    const timers = [400, 1200, 2500, 4000].map((delay) =>
      setTimeout(() => {
        if (!document.hidden) router.refresh();
      }, delay),
    );
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [terminalSeen, router]);

  const percent =
    progress.stageIndex !== null && progress.stageCount !== null && progress.stageCount > 0
      ? Math.min(100, Math.round(((progress.stageIndex + 1) / progress.stageCount) * 100))
      : null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-md border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"
    >
      <p className="flex items-center gap-2 text-sm font-medium">
        <LoaderCircle
          aria-hidden="true"
          className={`h-4 w-4${progress.closed ? "" : " animate-spin"}`}
        />
        {initialStatus === "queued" ? "Queued" : "Running"} —{" "}
        {progress.stage !== null
          ? progress.stageCount !== null && progress.stageIndex !== null
            ? `${progress.stage} (stage ${progress.stageIndex + 1} of ${progress.stageCount})`
            : progress.stage
          : "waiting for progress events…"}
      </p>
      {percent !== null ? (
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Analysis progress"
        >
          <div className="h-full bg-blue-600 transition-all" style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      {progress.closed ? (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-amber-700 dark:text-amber-300">
          <AlertTriangle aria-hidden="true" className="h-4 w-4" />
          Live stream ended.{" "}
          <Button variant="outline" onClick={() => router.refresh()}>
            Refresh status
          </Button>
        </p>
      ) : null}
    </div>
  );
}
