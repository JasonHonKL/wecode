import { Fragment } from "react";

/** Renders plain text, turning `backtick` spans into inline code. */
export function InlineText({ text }: { text: string }) {
  const parts = text.split("`");
  if (parts.length <= 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index}>{part}</code>
        ) : part ? (
          <Fragment key={index}>{part}</Fragment>
        ) : null,
      )}
    </>
  );
}
