import { cn } from "../../lib/utils";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const buttonBase =
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl font-semibold transition-[background-color,border-color,color,box-shadow] focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-55 aria-disabled:cursor-not-allowed aria-disabled:opacity-55";

const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    "bg-primary text-primary-foreground shadow-[0_1px_0_oklch(1_0_0/18%)_inset,0_1px_2px_oklch(0.22_0.018_255/12%)] hover:bg-primary/92 active:bg-primary/85",
  secondary:
    "border border-input bg-card text-foreground shadow-[0_1px_2px_oklch(0.22_0.018_255/5%)] hover:bg-muted active:bg-secondary",
  ghost: "text-foreground hover:bg-muted active:bg-secondary",
  danger:
    "border border-input bg-card text-danger shadow-[0_1px_2px_oklch(0.22_0.018_255/5%)] hover:border-danger/40 hover:bg-danger-soft",
};

const buttonSizes: Record<ButtonSize, string> = {
  sm: "min-h-9 px-3 text-sm",
  md: "min-h-11 px-4 text-sm",
  lg: "min-h-12 px-5 text-base",
};

export function buttonClass(
  variant: ButtonVariant = "primary",
  size: ButtonSize = "md",
  className?: string,
): string {
  return cn(buttonBase, buttonVariants[variant], buttonSizes[size], className);
}

export const fieldClass =
  "mt-1.5 block min-h-11 w-full rounded-xl border border-input bg-card px-3.5 py-2 text-base text-foreground shadow-[0_1px_2px_oklch(0.22_0.018_255/4%)] placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/25 disabled:bg-muted disabled:opacity-70 sm:text-sm";

export const labelClass = "block text-sm font-medium text-foreground";

export const hintClass = "mt-1.5 text-xs leading-5 text-muted-foreground";

export const cardClass = "rounded-2xl border border-border bg-card shadow-card";

export const linkClass =
  "font-semibold text-primary underline-offset-4 hover:underline focus-visible:underline";

export type PillTone = "neutral" | "green" | "amber" | "red" | "game" | "sun" | "outline";

const pillTones: Record<PillTone, string> = {
  neutral: "bg-secondary text-secondary-foreground",
  green: "bg-success-soft text-success",
  amber: "bg-warning-soft text-warning",
  red: "bg-danger-soft text-danger",
  game: "bg-game-soft text-game",
  sun: "bg-sun text-sun-foreground",
  outline: "border border-border bg-card text-muted-foreground",
};

export function pillClass(tone: PillTone = "neutral", className?: string): string {
  return cn(
    "inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold leading-5",
    pillTones[tone],
    className,
  );
}

export const noticeClass = {
  ok: "rounded-xl bg-success-soft px-3.5 py-2.5 text-sm font-medium text-success",
  error: "rounded-xl bg-danger-soft px-3.5 py-2.5 text-sm font-medium text-danger",
} as const;
