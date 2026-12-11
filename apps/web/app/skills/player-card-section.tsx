import type { ReactNode } from "react";

import { SectionHeading } from "../components/ui/page-header";
import PlayerCardsIsland from "../islands/player-cards";
import type { PlayerCardEntry } from "./player-card";

export type { PlayerCardEntry } from "./player-card";

export function PlayerCardSection({ players }: { players: readonly PlayerCardEntry[] }): ReactNode {
  return (
    <section aria-label="Player card">
      <SectionHeading title={players.length > 1 ? "Player cards" : "Player card"} />
      <PlayerCardsIsland players={players} />
    </section>
  );
}
