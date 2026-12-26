import type { ComponentProps, ReactNode } from "react";

const kinds = {
  primary: "bg-accent text-on-accent hover:opacity-90",
  human: "bg-human text-panel hover:opacity-90",
  plain: "border border-line bg-panel hover:border-muted",
  danger: "border border-bad text-bad hover:bg-bad hover:text-panel",
};
export function Button({ kind = "plain", className = "", ...props }: ComponentProps<"button"> & { kind?: keyof typeof kinds }) {
  return (
    <button
      type="button"
      {...props}
      className={`rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition disabled:cursor-not-allowed disabled:opacity-50 ${kinds[kind]} ${className}`}
    />
  );
}

export function Panel({ title, aside, children, className = "" }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-lg border border-line bg-panel p-5 ${className}`}>
      {(title || aside) && (
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-semibold">{title}</h2>
          <div className="text-sm text-muted">{aside}</div>
        </div>
      )}
      {children}
    </section>
  );
}

export const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p role="alert" className="rounded-md border border-bad px-3 py-2 text-sm text-bad">
      {children}
    </p>
  ) : null;

/** State as a dot and a word, so that it never depends on colour alone. */
export function Status({ tone, children }: { tone: "good" | "human" | "bad" | "muted"; children: ReactNode }) {
  const color = { good: "text-good", human: "text-human", bad: "text-bad", muted: "text-muted" }[tone];
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm font-medium ${color}`}>
      <span aria-hidden className="size-2 rounded-full bg-current" />
      {children}
    </span>
  );
}

export const ExternalLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">
    {children}
  </a>
);
