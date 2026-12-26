import type { ComponentProps, ReactNode } from "react";
import { IconTile, type IconName } from "./icons.tsx";

const kinds = {
  primary: "bg-accent text-white hover:bg-accent-strong",
  human: "bg-human-button text-ink hover:bg-human-button-strong",
  plain: "border border-line bg-panel text-accent hover:border-tint-strong hover:bg-tint",
  quiet: "text-muted hover:bg-tint hover:text-ink",
  danger: "border border-bad/40 text-bad hover:bg-bad-tint",
};
const sizes = { normal: "px-4 py-2 text-sm", large: "px-6 py-3 text-base" };
interface Look {
  kind?: keyof typeof kinds;
  size?: keyof typeof sizes;
}
/** For links that look like buttons. */
export const buttonClass = ({ kind = "plain", size = "normal" }: Look = {}) =>
  `inline-flex items-center justify-center gap-2 rounded-xl font-medium whitespace-nowrap transition-colors ${sizes[size]} ${kinds[kind]}`;

export function Button({ kind, size, className = "", ...props }: ComponentProps<"button"> & Look) {
  return (
    <button
      type="button"
      {...props}
      className={`${buttonClass({ ...(kind && { kind }), ...(size && { size }) })} disabled:pointer-events-none disabled:opacity-50 ${className}`}
    />
  );
}

export const cardClass = "rounded-2xl border border-line bg-panel shadow-card";

export function Panel(props: { title?: string; icon?: IconName; aside?: ReactNode; children: ReactNode; className?: string }) {
  const { title, icon, aside, children, className = "" } = props;
  return (
    <section className={`${cardClass} p-5 sm:p-7 ${className}`}>
      {(title || aside) && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {icon && <IconTile name={icon} />}
            <h2 className="text-lg font-semibold">{title}</h2>
          </div>
          {aside && <div className="text-sm text-muted">{aside}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="max-w-2xl">
      <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">{title}</h1>
      {children && <p className="mt-2 text-muted sm:text-lg">{children}</p>}
    </div>
  );
}

export const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p role="alert" className="rounded-xl bg-bad-tint px-4 py-3 text-sm text-bad">
      {children}
    </p>
  ) : null;

const tones = {
  good: "bg-good-tint text-good",
  human: "bg-human-tint text-human",
  bad: "bg-bad-tint text-bad",
  info: "bg-tint text-accent",
  muted: "bg-slate-100 text-muted",
};
export type Tone = keyof typeof tones;

/** State as a dot and words, so that it never depends on colour alone. */
export const Pill = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-sm font-medium whitespace-nowrap ${tones[tone]}`}>
    <span aria-hidden className="size-2 rounded-full bg-current" />
    {children}
  </span>
);

export const Waiting = ({ failed }: { failed: boolean }) => (
  <p className="text-sm text-muted">{failed ? "Not available right now." : "Loading…"}</p>
);

export const ExternalLink = ({ href, title, children }: { href: string; title?: string; children: ReactNode }) => (
  <a href={href} title={title} target="_blank" rel="noreferrer" className="text-accent underline-offset-4 hover:underline">
    {children}
  </a>
);
