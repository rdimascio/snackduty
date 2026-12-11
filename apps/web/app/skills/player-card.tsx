import type { ReactNode } from "react";
import { useEffect, useState } from "react";

import { ChevronRight } from "lucide-react";

import { cardTier } from "../ballplayer/card-tier";
import { cn } from "../lib/utils";
import { applyPlayerCardUpdate, subscribePlayerCardUpdates } from "./player-card-updates";

export interface PlayerCardArea {
  readonly area: string;
  readonly rating: number;
}

export interface PlayerCardEntry {
  readonly participantId: string;
  readonly label: string;
  readonly overall: number;
  readonly areas: readonly PlayerCardArea[];
  readonly teamId?: string;
  readonly seasonId?: string;
}

const areaLabels: Readonly<Record<string, string>> = {
  hitting: "Hitting",
  bunting: "Bunting",
  baserunning: "Baserunning",
  infield: "Infield",
  outfield: "Outfield",
  "first-base": "First base",
  pitching: "Pitching",
  catching: "Catching",
  "baseball-iq": "Baseball IQ",
  mental: "Mental",
};

export function areaLabel(area: string): string {
  return Object.hasOwn(areaLabels, area) ? (areaLabels[area] ?? area) : area;
}

export const NOT_STARTED_TEXT = "Not started";

export function areaRatingText(rating: number): string {
  return rating > 0 ? String(rating) : NOT_STARTED_TEXT;
}

export function playerCardPageHref(player: PlayerCardEntry): string {
  const query = new URLSearchParams();
  if (player.teamId !== undefined) query.set("team", player.teamId);
  if (player.teamId !== undefined && player.seasonId !== undefined) {
    query.set("season", player.seasonId);
  }
  const path = `/app/roster/${encodeURIComponent(player.participantId)}`;
  const search = query.toString();
  return search === "" ? path : `${path}?${search}`;
}

const TOP_RATING = 99;

const BAR_WIDTHS = [
  "w-0",
  "w-[5%]",
  "w-[10%]",
  "w-[15%]",
  "w-[20%]",
  "w-[25%]",
  "w-[30%]",
  "w-[35%]",
  "w-[40%]",
  "w-[45%]",
  "w-[50%]",
  "w-[55%]",
  "w-[60%]",
  "w-[65%]",
  "w-[70%]",
  "w-[75%]",
  "w-[80%]",
  "w-[85%]",
  "w-[90%]",
  "w-[95%]",
  "w-full",
] as const;

function barWidthClass(rating: number): string {
  const steps = BAR_WIDTHS.length - 1;
  const step = Math.round((Math.min(Math.max(rating, 0), TOP_RATING) / TOP_RATING) * steps);
  const visibleStep = rating > 0 ? Math.max(step, 1) : 0;
  return BAR_WIDTHS[visibleStep] ?? "w-0";
}

function startedCount(areas: readonly PlayerCardArea[]): number {
  return areas.filter((entry) => entry.rating > 0).length;
}

interface AreaRowTone {
  readonly row: string;
  readonly label: string;
  readonly rating: string;
  readonly notStarted: string;
  readonly track: string;
  readonly emptyTrack: string;
  readonly fill: string;
}

const lightRow: AreaRowTone = {
  row: "gap-3",
  label: "text-sm font-medium",
  rating: "text-sm font-display font-bold",
  notStarted: "text-[0.8125rem] text-muted-foreground",
  track: "h-2 bg-accent",
  emptyTrack: "h-2 border border-dashed border-input",
  fill: "bg-linear-to-r from-primary/75 to-primary",
};

const collectibleRow: AreaRowTone = {
  row: "gap-2",
  label: "min-w-0 truncate text-xs font-medium text-chalk/85 sm:text-[0.8125rem]",
  rating: "font-display text-base font-extrabold leading-none text-chalk",
  notStarted: "text-[0.6875rem] text-muted-foreground",
  track: "h-1.5 bg-white/10",
  emptyTrack: "h-1.5 border border-dashed border-white/15",
  fill: "bg-linear-to-r from-(--tier-2) to-(--tier-1)",
};

function AreaRow({ entry, tone }: { entry: PlayerCardArea; tone: AreaRowTone }): ReactNode {
  const started = entry.rating > 0;
  return (
    <div className={cn("relative flex items-baseline justify-between pb-3.5", tone.row)}>
      <dt className={tone.label}>{areaLabel(entry.area)}</dt>
      <dd className={cn("shrink-0 tabular-nums", started ? tone.rating : tone.notStarted)}>
        {areaRatingText(entry.rating)}
        <span
          aria-hidden="true"
          className={cn(
            "absolute inset-x-0 bottom-0 overflow-hidden rounded-full",
            started ? tone.track : tone.emptyTrack,
          )}
        >
          <span
            className={cn("block h-full rounded-full", tone.fill, barWidthClass(entry.rating))}
          />
        </span>
      </dd>
    </div>
  );
}

function CollectibleTile({ player }: { player: PlayerCardEntry }): ReactNode {
  const tier = cardTier(player.overall);
  return (
    <li className={`card-surface player-card player-tile tier-${tier} relative`}>
      <div className="card-face relative isolate flex h-full flex-col overflow-hidden px-5 pt-5 pb-3">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 pt-1">
            <p className="font-display text-[1.75rem] leading-[0.95] font-extrabold tracking-wide break-words uppercase">
              <a
                aria-label={`Open ${player.label}'s player card`}
                className="tile-link focus-visible:outline-none"
                href={playerCardPageHref(player)}
              >
                {player.label}
              </a>
            </p>
            <span aria-hidden="true" className="mt-2.5 flex items-center gap-1.5">
              <span className="tier-badge block h-1.5 w-9 rounded-full" />
              <ChevronRight className="size-4 text-(--tier-1)" strokeWidth={2.5} />
            </span>
          </div>
          <p className="flex shrink-0 flex-col items-end text-[0.6875rem] font-bold tracking-[0.2em] uppercase">
            <span className="text-muted-foreground">Overall </span>
            <span className="font-display text-4xl foil-text mt-1 text-[3.25rem]! leading-[0.85] font-extrabold tracking-normal tabular-nums">
              {player.overall}
            </span>
          </p>
        </div>
        {player.areas.length === 0 ? null : (
          <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 border-t border-white/10 pt-4">
            {player.areas.map((entry) => (
              <AreaRow entry={entry} key={entry.area} tone={collectibleRow} />
            ))}
          </dl>
        )}
      </div>
    </li>
  );
}

function SkillBreakdown({ player }: { player: PlayerCardEntry }): ReactNode {
  const started = startedCount(player.areas);
  return (
    <li className="@container overflow-hidden rounded-2xl border border-border bg-card shadow-card">
      <div className="bg-sun/40 px-4 py-4 sm:px-5">
        <p className="font-display text-lg font-bold tracking-tight">Skills</p>
        <p className="mt-0.5 text-[0.8125rem] tabular-nums text-sun-foreground">
          {player.areas.length === 0
            ? "Nothing scored yet"
            : `${started} of ${player.areas.length} started`}
        </p>
      </div>
      {player.areas.length === 0 ? null : (
        <dl className="grid gap-x-8 gap-y-3 px-4 pt-4 pb-5 sm:px-5 @lg:grid-cols-2">
          {player.areas.map((entry) => (
            <AreaRow entry={entry} key={entry.area} tone={lightRow} />
          ))}
        </dl>
      )}
    </li>
  );
}

export type PlayerCardsProps = {
  readonly players: readonly PlayerCardEntry[];
  readonly showName?: boolean | undefined;
};

export function PlayerCardList({ players, showName = true }: PlayerCardsProps): ReactNode {
  if (!showName) {
    return (
      <ul className="grid gap-3">
        {players.map((player) => (
          <SkillBreakdown key={player.participantId} player={player} />
        ))}
      </ul>
    );
  }
  return (
    <ul className={cn("mt-3 grid gap-5", players.length > 1 && "md:grid-cols-2")}>
      {players.map((player) => (
        <CollectibleTile key={player.participantId} player={player} />
      ))}
    </ul>
  );
}

export function LivePlayerCards({
  players: initialPlayers,
  showName,
  target,
}: PlayerCardsProps & { readonly target?: EventTarget }): ReactNode {
  const [players, setPlayers] = useState<readonly PlayerCardEntry[]>(initialPlayers);
  useEffect(
    () =>
      subscribePlayerCardUpdates(
        (update) => setPlayers((current) => applyPlayerCardUpdate(current, update)),
        target,
      ),
    [target],
  );
  return <PlayerCardList players={players} showName={showName} />;
}
