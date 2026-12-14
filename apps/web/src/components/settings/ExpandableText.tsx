import { useGT } from "gt-react";

import { InlineButton } from "../ui/button";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";

export function ExpandableText({
  text,
  collapsedText = text,
  className,
  collapsedClassName = "line-clamp-3",
  expandLabel,
}: {
  text: string;
  collapsedText?: string;
  className?: string;
  collapsedClassName?: string;
  expandLabel?: string;
}) {
  const gt = useGT();
  const textId = useId();
  const [expanded, setExpanded] = useState(false);
  const canExpand = collapsedText !== text || text.length > 180 || text.includes("\n");
  // A long single-line error is already fully visible when line-clamp does not clip it,
  // so the collapsed view is cut short and expanding reveals the rest.
  const collapsed =
    collapsedText === text && text.length > 180
      ? `${text.slice(0, 160).trimEnd()}…`
      : collapsedText;

  return (
    <div className={cn("min-w-0", className)}>
      <div
        id={textId}
        className={cn(
          "whitespace-pre-wrap break-words",
          !expanded && canExpand ? collapsedClassName : null,
        )}
      >
        {expanded ? text : collapsed}
      </div>
      {canExpand ? (
        <InlineButton
          aria-expanded={expanded}
          aria-controls={textId}
          tone="muted"
          className="mt-1"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? gt`Show less` : (expandLabel ?? gt`Show full error`)}
        </InlineButton>
      ) : null}
    </div>
  );
}
