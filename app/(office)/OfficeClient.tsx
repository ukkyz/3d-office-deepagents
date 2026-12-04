"use client";

import { useEffect } from "react";
import { OFFICE_MARKUP } from "./markup";

export default function OfficeClient() {
  useEffect(() => {
    let cancelled = false;
    let shutdown: (() => void) | undefined;
    import("../../lib/office/main.js").then((office) => {
      if (cancelled) return;
      shutdown = office.shutdown;
      void office.boot();
    });
    return () => {
      cancelled = true;
      shutdown?.();
    };
  }, []);

  return <div className="office-root" dangerouslySetInnerHTML={{ __html: OFFICE_MARKUP }} />;
}
