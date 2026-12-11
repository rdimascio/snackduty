import type { ReactNode } from "react";

import { cn } from "../lib/utils";

export type MascotMood = "happy" | "cheer";

/** Coach Blooper: an original baseball with a field-green cap, drawn with classes only. */
export function CoachMascot({
  className,
  mood = "happy",
}: {
  className?: string;
  mood?: MascotMood;
}): ReactNode {
  const cheering = mood === "cheer";
  return (
    <svg
      aria-hidden="true"
      className={cn("lesson-mascot", className)}
      focusable="false"
      viewBox="0 0 140 150"
    >
      <ellipse className="mascot-shadow" cx="70" cy="142" rx="34" ry="6" />
      <path className="mascot-arm" d="M30 90 C 18 80 12 66 12 54" />
      <circle className="mascot-hand" cx="12" cy="50" r="8" />
      <path
        className="mascot-arm"
        d={cheering ? "M110 102 C 120 108 128 110 134 108" : "M110 100 C 118 106 122 112 124 118"}
      />
      <circle className="mascot-hand" cx={cheering ? 136 : 124} cy={cheering ? 107 : 121} r="8" />
      <circle className="mascot-ball" cx="70" cy="88" r="44" />
      <path className="mascot-seam" d="M38 58 C 52 74 52 104 38 120" />
      <path className="mascot-stitch" d="M38 58 C 52 74 52 104 38 120" />
      <path className="mascot-seam" d="M102 58 C 88 74 88 104 102 120" />
      <path className="mascot-stitch" d="M102 58 C 88 74 88 104 102 120" />
      <path className="mascot-cap" d="M28.6 72 A44 44 0 0 1 111.4 72 Z" />
      <path className="mascot-cap-band" d="M28.6 72 L 111.4 72 L 112.6 78 L 27.4 78 Z" />
      <path className="mascot-brim" d="M70 72 C 96 66 120 68 134 78 C 118 84 92 82 70 78 Z" />
      <circle className="mascot-cap-button" cx="70" cy="44" r="4" />
      <path
        className="mascot-cap-logo"
        d="M70.0 50.0 L 71.8 54.6 L 76.7 54.8 L 72.9 57.9 L 74.1 62.7 L 70.0 60.0 L 65.9 62.7 L 67.1 57.9 L 63.3 54.8 L 68.2 54.6 Z"
      />
      <ellipse className="mascot-eye" cx="56" cy="92" rx="6.5" ry="8.5" />
      <ellipse className="mascot-eye" cx="84" cy="92" rx="6.5" ry="8.5" />
      <circle className="mascot-eye-shine" cx="58.5" cy="88.5" r="2.4" />
      <circle className="mascot-eye-shine" cx="86.5" cy="88.5" r="2.4" />
      <ellipse className="mascot-cheek" cx="44" cy="106" rx="6" ry="3.6" />
      <ellipse className="mascot-cheek" cx="96" cy="106" rx="6" ry="3.6" />
      <path
        className="mascot-mouth"
        d={cheering ? "M56 106 Q 70 126 84 106 Z" : "M58 108 Q 70 120 82 108 Z"}
      />
    </svg>
  );
}
