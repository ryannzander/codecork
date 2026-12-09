"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

export function Counter() {
  const [count, setCount] = useState(0);
  return (
    <section className="mt-12 flex items-center gap-4">
      <Button onClick={() => setCount((c) => c + 1)}>Clicked {count} times</Button>
      <>
        <span className="text-sm text-slate-500">State survives Fast Refresh.</span>
      </>
    </section>
  );
}
