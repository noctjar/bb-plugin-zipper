// A tooltip that also names the control for screen readers. Wrap any icon
// button (or a disabled one: the span keeps the tooltip working).
import * as React from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";

export function Tip({
  label,
  children,
  side = "top",
}: {
  label: string;
  children: React.ReactElement<{ "aria-label"?: string }>;
  side?: "top" | "bottom" | "left" | "right";
}) {
  const child = React.isValidElement(children)
    ? React.cloneElement(children, { "aria-label": children.props["aria-label"] ?? label })
    : children;
  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">{child}</span>
        </TooltipTrigger>
        <TooltipContent side={side}>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
