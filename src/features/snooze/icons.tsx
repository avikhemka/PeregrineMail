// Workflow glyphs on the app's 16 px / 1.4 stroke grid (see src/app/icons.tsx).

type P = { size?: number; className?: string };

const Svg = ({ size = 16, className, children }: P & { children: React.ReactNode }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    {children}
  </svg>
);

/** Snoozed: a clock with a small "z". */
export const IconSnooze = (p: P) => (
  <Svg {...p}>
    <circle cx="7.5" cy="8.5" r="5" />
    <path d="M7.5 6v2.7l1.7 1.1" />
    <path d="M11.2 2.2h2.6l-2.6 2.6h2.6" strokeWidth={1.2} />
  </Svg>
);

/** Scheduled: a paper plane with a clock tick. */
export const IconScheduled = (p: P) => (
  <Svg {...p}>
    <path d="M13.6 2.4 2.4 7.1l4.3 1.6 1.6 4.3 2-4.6" />
    <path d="m6.7 8.7 3.3-3.3" />
    <circle cx="12.2" cy="11.8" r="2.4" strokeWidth={1.2} />
    <path d="M12.2 10.8v1.1l.7.5" strokeWidth={1.1} />
  </Svg>
);

export const IconClockSmall = ({ size = 12, className }: P) => (
  <Svg size={size} className={className}>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M8 4.8V8l2.2 1.4" />
  </Svg>
);

export const IconBell = ({ size = 13, className }: P) => (
  <Svg size={size} className={className}>
    <path d="M4 11V7.3a4 4 0 0 1 8 0V11l1 1.2H3L4 11Z" />
    <path d="M6.7 13.6a1.4 1.4 0 0 0 2.6 0" />
  </Svg>
);

/** Split tab editor / reorder handle. */
export const IconGrip = ({ size = 12, className }: P) => (
  <Svg size={size} className={className}>
    <path d="M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01" strokeWidth={2.2} />
  </Svg>
);
