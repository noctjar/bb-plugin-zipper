// A small (i) button that opens a popover with context and good-to-knows.
// Click or keyboard to open (works on touch screens), Escape or click away to close.
import * as React from "react";
import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

export function InfoButton({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`About: ${title}`}
          className="inline-flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
        >
          <Info className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[90vw] space-y-2 p-3 text-xs leading-relaxed" align="start">
        <div className="text-sm font-medium">{title}</div>
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** A labelled list inside an InfoButton: "Good to know", "Best practice", … */
export function InfoList({ heading, items }: { heading: string; items: React.ReactNode[] }) {
  return (
    <div>
      <div className="font-medium">{heading}</div>
      <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-muted-foreground">
        {items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ul>
    </div>
  );
}
