# Snackday design system

The Snackday brand (the team app, sign-in, invite and marketing pages). Ballplayer and the coach site keep their own dark theme, scoped by `data-brand` in `apps/web/app/styles/app.css`.

Reference board: the "Snackday redesign" collection on Mobbin (FotMob, Luma, Partiful, Apple Invites, Strava, Calendly, Duolingo and others).

## Principles

1. **The next thing first.** Home leads with the next event: date, time, place, your RSVP and your duty. A parent answers "where and when" without a tap.
2. **One primary action per screen.** One filled green button per view. Everything else is secondary, ghost or a text link.
3. **Status is a word plus a tinted pill.** Never color alone. Fixed meanings:
   - green (`success`): going, covered, done.
   - amber (`warning`): open, needs a reply, pending, expiring.
   - red (`danger`): cancelled, not going, error, destructive.
   - gray (`secondary`): no reply, past, locked, someone else has it.
   - sun (`sun`): it is yours ("You", your duty, your child).
4. **Never hide a state change.** Cancelled events stay in the list with a red pill and struck-through time. Claimed duties show who has them.
5. **Writes happen in place.** RSVP, claim, release and assign happen on the row. Full pages only for create and edit flows.
6. **Coach controls stay quiet.** Parents see the clean view. Coach-only controls (assign, add slot, edit) use secondary or ghost styles and sit at the end of a card, never above the content.
7. **Kid surfaces may be playful; adult surfaces stay calm.** The player card and the lesson may use bold color, big numbers and motion. The shell, schedule, duties, roster and team pages use white cards on a light gray background.
8. **Same structure on every screen size.** Phone: top bar, content, bottom tab bar (Home, Schedule, Duties, Roster, Team; Account sits in the top bar). Desktop: a 248px sidebar with the same sections plus Account.
9. **Plain words.** Sentence case. Short labels. No placeholder copy ("Your team", "Account setup pending") in a signed-in view.

## Tokens (`apps/web/app/styles/app.css`)

| Token                                      | Use                                                |
| ------------------------------------------ | -------------------------------------------------- |
| `bg-background`                            | app background, light warm gray                    |
| `bg-card`, `border-border`, `shadow-card`  | every card                                         |
| `text-foreground`, `text-muted-foreground` | body and meta text                                 |
| `bg-primary` / `text-primary`              | the one primary button, current nav item, links    |
| `bg-accent` / `text-accent-foreground`     | soft green fill: current nav item, selected option |
| `success`, `warning`, `danger` (+ `-soft`) | status text (+ tinted pill fill)                   |
| `sun`, `sun-foreground`                    | "yours" highlights                                 |
| `game`, `game-soft`                        | the Game kind pill (clay)                          |

Do not write raw colors in components. The only exceptions are the avatar tones in `components/ui/avatar.tsx` and the brand mark.

## Type

- Body: the system UI font (`font-sans`): SF Pro on Apple devices, Segoe UI or Roboto elsewhere. Snackday loads no web font; production serves `/fonts/*` only on the Ballplayer and coach hosts.
- Headings: `font-display` (SF Pro Rounded where the browser supports `ui-rounded`, else the system font), `font-bold tracking-tight`.
- Sizes (only these): page title 28/32px (`text-[1.75rem] sm:text-[2rem]`), section title 18px (`text-lg`), card title 17px (`text-[1.0625rem] font-semibold`), body 15px (`text-[0.9375rem]`) or 14px (`text-sm`), meta 13px (`text-[0.8125rem]`), pill 12px (`text-xs`).
- Use `tabular-nums` for times, dates and counts.
- No ALL CAPS except the month band in `DateTile`.

## Spacing and shape

- 4px grid. Page gutter 16px on phones, 24px on tablets, 40px on desktop. Content max width 896px (`max-w-4xl`).
- Cards: `rounded-2xl` (16px), 16px padding on phones, 20px from `sm`. 12px between stacked cards.
- Buttons and inputs: `rounded-xl` (12px), 44px tall (`md`), 36px (`sm`) inside dense rows.
- Pills: full radius.
- Hairline borders plus a soft 1px shadow. No heavy shadows.
- List rows inside a card: `divide-y divide-border`, 56–64px tall, one element on the right.

## Components (`apps/web/app/components/ui/`)

| Component                                  | File              | Use                                                                                           |
| ------------------------------------------ | ----------------- | --------------------------------------------------------------------------------------------- |
| `buttonClass(variant, size)`               | `styles.ts`       | every `<button>` and button-styled link. Variants: `primary`, `secondary`, `ghost`, `danger`. |
| `ButtonLink`                               | `button.tsx`      | a link styled as a button                                                                     |
| `fieldClass`, `labelClass`, `hintClass`    | `styles.ts`       | every input, select and textarea; its label; its help text                                    |
| `cardClass`                                | `styles.ts`       | a white card                                                                                  |
| `pillClass(tone)`                          | `styles.ts`       | status and kind pills. Tones: `neutral`, `green`, `amber`, `red`, `game`, `sun`, `outline`    |
| `noticeClass.ok` / `.error`                | `styles.ts`       | the result line after a write (`role="status"` / `role="alert"`)                              |
| `linkClass`                                | `styles.ts`       | an inline text link                                                                           |
| `PageHeader`                               | `page-header.tsx` | the top of every page: `context` (team name), `title` (page name), `description`, `actions`   |
| `SectionHeading`                           | `page-header.tsx` | an `h2` with optional meta on the right                                                       |
| `DateTile`                                 | `date-tile.tsx`   | month / day / weekday tile for an event date                                                  |
| `Avatar`                                   | `avatar.tsx`      | initials in a tinted circle for an adult or a child                                           |
| `EmptyState`, `ErrorState`, `LoadingState` | `../states/`      | page states                                                                                   |

Icons come from `lucide-react`, 16–20px, `aria-hidden="true"`, stroke 1.9 (2.25 when active).

## Page pattern

```tsx
<PageHeader
  context={teamName}            // small gray line above the title
  title="Schedule"              // the page name, never the team name
  description={`${season} · Times in ${timeZone}`}
  actions={canManage ? <ButtonLink href="…">Create event</ButtonLink> : undefined}
/>
<section className="mt-8">
  <SectionHeading title="Upcoming" />
  <ul className="mt-4 space-y-3">…cards…</ul>
</section>
```

## Rules that the platform enforces

- The Content-Security-Policy blocks inline `style` attributes and inline scripts. Use classes only. SVG presentation attributes (`fill`, `stroke`) are fine.
- Keep every accessible name, form label, `aria-label`, `role` and visible string that `e2e/` or `apps/web/test/` asserts, unless the test changes in the same commit for a stated reason.
- Never put child-sensitive data in a new place (logs, titles, analytics).
