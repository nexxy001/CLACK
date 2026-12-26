import type { ComponentProps, ReactNode } from "react";

const kinds = {
  primary: "bg-accent text-white hover:bg-accent-strong",
  ink: "bg-ink text-white hover:bg-ink/85",
  human: "bg-human-button text-ink hover:bg-human-button-strong",
  plain: "border border-line bg-panel text-ink hover:border-ink",
  quiet: "text-muted hover:text-ink",
  danger: "border border-bad/40 text-bad hover:bg-bad-tint",
};
const sizes = { small: "h-9 px-3.5 text-sm", normal: "h-11 px-5 text-sm", large: "h-14 px-8 text-lg" };
interface Look {
  kind?: keyof typeof kinds;
  size?: keyof typeof sizes;
}
/** For links that look like buttons. */
export const buttonClass = ({ kind = "plain", size = "normal" }: Look = {}) =>
  `inline-flex items-center justify-center rounded-lg font-semibold whitespace-nowrap transition-colors ${sizes[size]} ${kinds[kind]}`;

export function Button({ kind, size, className = "", ...props }: ComponentProps<"button"> & Look) {
  return (
    <button
      type="button"
      {...props}
      className={`${buttonClass({ ...(kind && { kind }), ...(size && { size }) })} disabled:pointer-events-none disabled:opacity-40 ${className}`}
    />
  );
}

export const Container = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <div className={`mx-auto max-w-6xl px-5 sm:px-8 ${className}`}>{children}</div>
);

/** A full-width tinted area, for the one thing on a page to look at. */
export const Band = ({ children }: { children: ReactNode }) => (
  <section className="border-y border-line bg-surface">{children}</section>
);

/** Title in the first of four columns, content in the other three. The stats bar uses the same columns. */
export function Section({ title, note, rule, children }: { title: ReactNode; note?: ReactNode; rule?: boolean; children: ReactNode }) {
  return (
    <Container>
      <section className={`grid gap-y-6 py-12 sm:py-16 lg:grid-cols-4 ${rule ? "border-t border-line" : ""}`}>
        <div className="lg:pr-8">
          <h2 className="text-2xl leading-tight">{title}</h2>
          {note && <div className="mt-2 text-sm text-muted">{note}</div>}
        </div>
        <div className="min-w-0 lg:col-span-3 lg:pl-8">{children}</div>
      </section>
    </Container>
  );
}

/** A titled part of a page, without a box around it. */
export function Block({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-5 flex min-h-11 flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export const PageTitle = ({ title, children }: { title: string; children?: ReactNode }) => (
  <div className="max-w-2xl">
    <h1 className="text-4xl leading-[1.05] text-balance sm:text-6xl">{title}</h1>
    {children && <p className="mt-4 text-lg text-muted">{children}</p>}
  </div>
);

export const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p role="alert" className="border-l-2 border-bad bg-bad-tint px-4 py-3 text-sm text-bad">
      {children}
    </p>
  ) : null;

const tones = {
  good: "bg-good-tint text-good",
  human: "bg-human-tint text-human",
  bad: "bg-bad-tint text-bad",
  info: "bg-accent/8 text-accent",
  muted: "bg-ink/5 text-muted",
};
export type Tone = keyof typeof tones;

/** State as a dot and words, so that it never depends on colour alone. */
export const Pill = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-sm font-semibold whitespace-nowrap ${tones[tone]}`}>
    <span aria-hidden className="size-1.5 rounded-full bg-current" />
    {children}
  </span>
);

export const Waiting = ({ failed }: { failed: boolean }) => (
  <p className="text-muted">{failed ? "Not available right now." : "Loading…"}</p>
);

export const linkClass = "font-medium text-accent underline-offset-4 hover:underline";
export const ExternalLink = ({ href, title, children }: { href: string; title?: string; children: ReactNode }) => (
  <a href={href} title={title} target="_blank" rel="noreferrer" className={linkClass}>
    {children}
  </a>
);
