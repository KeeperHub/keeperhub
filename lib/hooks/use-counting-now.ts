"use client";

import { useEffect, useState } from "react";
import { serverNow } from "@/lib/server-clock";

/** The server's time, renewed every second while `counting`. */
export function useCountingNow(counting: boolean): number {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    if (!counting) {
      return;
    }
    setNow(serverNow());
    const timer = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(timer);
  }, [counting]);
  return now;
}
