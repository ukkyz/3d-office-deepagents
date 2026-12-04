"use client";

import { useEffect, useRef, useState } from "react";

let initialized = false;

export default function Mermaid({ id, code }: { id: string; code: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mermaid = (await import("mermaid")).default;
        if (!initialized) {
          mermaid.initialize({
            startOnLoad: false,
            theme: "dark",
            securityLevel: "strict",
            fontFamily: "var(--sans)",
          });
          initialized = true;
        }
        const renderId = `mmd-${id}-${Math.random().toString(36).slice(2)}`;
        const { svg } = await mermaid.render(renderId, code);
        if (!cancelled && ref.current) {
          ref.current.innerHTML = svg;
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, code]);

  if (error) {
    return (
      <div className="notice bad">
        <b>Diagram could not render:</b> {error}
        <pre>{code}</pre>
      </div>
    );
  }
  return <div className="mermaid" ref={ref} aria-label={`diagram ${id}`} />;
}