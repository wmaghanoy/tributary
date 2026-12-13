import { useEffect, useState } from "react";
import type { CaptionSeg } from "../lib/rtc/signaling";

/**
 * Live-caption overlay: shows the most recent spoken segments (speaker + text)
 * at the bottom of the video stage. Captions fade out ~12s after they arrive.
 */
export function CaptionOverlay({ captions }: { captions: CaptionSeg[] }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 2000);
    return () => clearInterval(timer);
  }, []);

  const now = Date.now();
  const visible = captions.filter((c) => now - c.atMs < 12_000).slice(-3);
  if (visible.length === 0) return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-2 z-10 flex flex-col items-center gap-1 px-4">
      {visible.map((c, i) => (
        <div
          key={`${c.participantId}-${c.atMs}-${i}`}
          className="max-w-[85%] rounded-lg bg-black/75 px-3 py-1.5 text-center text-sm leading-snug text-gray-100 shadow-lg"
        >
          <span className="mr-2 font-semibold text-accent">{c.name}:</span>
          {c.text}
        </div>
      ))}
    </div>
  );
}