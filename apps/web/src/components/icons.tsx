const shapes = {
  desktop: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>,
  money: <><circle cx="12" cy="12" r="9" /><path d="M14.5 9.3c-.4-.8-1.3-1.3-2.5-1.3-1.5 0-2.5.8-2.5 2s1 1.7 2.5 2 2.5.9 2.5 2.1-1 1.9-2.5 1.9c-1.3 0-2.2-.5-2.6-1.4M12 6.5V8M12 16v1.5" /></>,
  flame: <path d="M12 3c.5 3.2 5.5 5.3 5.5 10.5a5.5 5.5 0 0 1-11 0c0-2 .9-3.3 2-4.5.3 1.5 1 2.2 1.8 2.5C10 8.5 10.5 5.5 12 3Z" />,
  verified: <><path d="M12 3 5 6v5.5c0 4.3 2.9 7.8 7 9.5 4.1-1.7 7-5.2 7-9.5V6l-7-3Z" /><path d="m9 12 2.2 2.2L15.2 10" /></>,
  wallet: <><path d="M18 8V6.5A1.5 1.5 0 0 0 16.5 5H5.5a2 2 0 0 0 0 4H19a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 19 19H5.5a2 2 0 0 1-2-2V7" /><path d="M16.5 14h.01" /></>,
  chevron: <path d="m7 10 5 5 5-5" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></>,
  camera: <><path d="M4.5 8h3L9 5.5h6L16.5 8h3A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-8A1.5 1.5 0 0 1 4.5 8Z" /><circle cx="12" cy="13" r="3.2" /></>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1" /></>,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
};
export type IconName = keyof typeof shapes;

export const Icon = ({ name, className = "size-5" }: { name: IconName; className?: string }) => (
  <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`}>
    {shapes[name]}
  </svg>
);

export const IconTile = ({ name }: { name: IconName }) => (
  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-tint text-accent">
    <Icon name={name} />
  </span>
);
