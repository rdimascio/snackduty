import { readdirSync, readFileSync } from "node:fs";

import { staticCacheControl } from "@lesto/runtime";
import type { AnyLestoResponse } from "@lesto/web";

const FONT_EXTENSION = ".woff2";

export const FONT_ROUTE = "/fonts/:file";

/** Answers one `/fonts/:file` request with the font's bytes or a 404. */
export type FontSource = (file: string) => AnyLestoResponse;

export const FONT_NOT_FOUND: AnyLestoResponse = {
  status: 404,
  headers: { "content-type": "text/plain" },
  body: "Not Found",
};

function loadPublicFonts(): ReadonlyMap<string, Uint8Array> {
  const directory = new URL("../../public/fonts/", import.meta.url);
  const fonts = new Map<string, Uint8Array>();
  for (const file of readdirSync(directory)) {
    if (file.endsWith(FONT_EXTENSION)) {
      fonts.set(file, new Uint8Array(readFileSync(new URL(file, directory))));
    }
  }
  return fonts;
}

let publicFonts: ReadonlyMap<string, Uint8Array> | undefined;

/**
 * Reads `public/fonts` on the first font request, never at import: a Worker
 * module has no `import.meta.url` and no disk, and still imports this file.
 */
export const fontResponse: FontSource = (file) => {
  publicFonts ??= loadPublicFonts();
  const font = publicFonts.get(file);
  if (font === undefined) return FONT_NOT_FOUND;
  return {
    status: 200,
    headers: {
      "content-type": "font/woff2",
      "cache-control": staticCacheControl(file),
      "x-content-type-options": "nosniff",
    },
    body: font,
  };
};
