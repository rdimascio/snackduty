import type { ReactNode } from "react";
import { useEffect, useState } from "react";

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

function AreaRow({ entry }: { entry: PlayerCardArea }): ReactNode {
  const started = entry.rating > 0;
  return (
    <div className="relative flex items-baseline justify-between gap-3 pb-3.5">
      <dt className="text-sm font-medium">{areaLabel(entry.area)}</dt>
      <dd
        className={cn(
          "text-sm tabular-nums",
          started ? "font-display font-bold" : "text-[0.8125rem] text-muted-foreground",
        )}
      >
        {areaRatingText(entry.rating)}
        <span
          aria-hidden="true"
          className={cn(
            "absolute inset-x-0 bottom-0 h-2 overflow-hidden rounded-full",
            started ? "bg-accent" : "border border-dashed border-input",
          )}
        >
          <span
            className={cn(
              "block h-full rounded-full bg-linear-to-r from-primary/75 to-primary",
              barWidthClass(entry.rating),
            )}
          />
        </span>
      </dd>
    </div>
  );
}

function OverallTile({ overall }: { overall: number }): ReactNode {
  return (
    <p className="flex min-w-20 shrink-0 flex-col items-center rounded-2xl bg-card px-3 py-2 text-xs font-semibold shadow-card">
      <span className="text-muted-foreground">Overall </span>
      <span className="font-display text-4xl font-bold leading-tight tracking-tight tabular-nums">
        {overall}
      </span>
    </p>
  );
}

function PlayerCardItem({
  player,
  showName,
}: {
  player: PlayerCardEntry;
  showName: boolean;
}): ReactNode {
  const started = startedCount(player.areas);
  return (
    <li className="@container overflow-hidden rounded-2xl border border-border bg-card shadow-card">
      <div className="flex items-center justify-between gap-4 bg-sun/40 px-4 py-4 sm:px-5">
        <div className="min-w-0">
          {showName ? (
            <p className="truncate font-display text-xl font-bold tracking-tight">{player.label}</p>
          ) : (
            <>
              <p className="font-display text-lg font-bold tracking-tight">Skills</p>
              <p className="mt-0.5 text-[0.8125rem] tabular-nums text-sun-foreground">
                {player.areas.length === 0
                  ? "Nothing scored yet"
                  : `${started} of ${player.areas.length} started`}
              </p>
            </>
          )}
        </div>
        <OverallTile overall={player.overall} />
      </div>
      {player.areas.length === 0 ? null : (
        <dl className="grid gap-x-8 gap-y-3 px-4 pt-4 pb-5 sm:px-5 @lg:grid-cols-2">
          {player.areas.map((entry) => (
            <AreaRow entry={entry} key={entry.area} />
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
  return (
    <ul className={cn("mt-3 grid gap-3", players.length > 1 && "lg:grid-cols-2")}>
      {players.map((player) => (
        <PlayerCardItem key={player.participantId} player={player} showName={showName} />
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
