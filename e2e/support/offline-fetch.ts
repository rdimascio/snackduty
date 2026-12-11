import { FIXTURE_JSON, FIXTURE_MEDIA, isLoopback } from "./reel-fixture";
import type { FixtureMedia } from "./reel-fixture";

type Fetch = typeof globalThis.fetch;

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class BlockedRequestError extends TypeError {
  constructor(readonly url: string) {
    super(`the e2e scenario server blocks non-loopback request ${url}`);
  }
}

function requestUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

function requestMethod(input: string | URL | Request, init?: RequestInit): string {
  return (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
}

function followInit(status: number, method: string, init?: RequestInit): RequestInit {
  const becomesGet = status === 303 || ((status === 301 || status === 302) && method === "POST");
  if (!becomesGet) return { ...init, redirect: "manual" };
  const { body: _body, ...rest } = init ?? {};
  return { ...rest, method: "GET", redirect: "manual" };
}

const BYTE_RANGE = /^bytes=(\d*)-(\d*)$/u;

function requestHeader(input: string | URL | Request, init: RequestInit | undefined, name: string) {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
  return headers.get(name);
}

/** The fixture bytes, sliced to a single `Range` the way the media CDN answers one. */
export function fixtureMediaResponse(media: FixtureMedia, range: string | null): Response {
  const bytes = media.body();
  const base = { "content-type": media.contentType, "accept-ranges": "bytes" };
  const match = range === null ? null : BYTE_RANGE.exec(range);
  if (match === null) {
    return new Response(bytes, {
      headers: { ...base, "content-length": String(bytes.length) },
    });
  }
  const [, from = "", to = ""] = match;
  const start = from === "" ? Math.max(bytes.length - Number(to), 0) : Number(from);
  const end = from === "" || to === "" ? bytes.length - 1 : Math.min(Number(to), bytes.length - 1);
  if (start > end || start >= bytes.length) {
    return new Response(null, {
      status: 416,
      headers: { ...base, "content-range": `bytes */${bytes.length}` },
    });
  }
  const slice = bytes.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    headers: {
      ...base,
      "content-length": String(slice.length),
      "content-range": `bytes ${start}-${end}/${bytes.length}`,
    },
  });
}

export function createOfflineFetch(networkFetch: Fetch, block: (url: string) => void) {
  const refuse = (url: string): never => {
    block(url);
    throw new BlockedRequestError(url);
  };

  const loopbackFetch = async (
    input: string | URL | Request,
    init: RequestInit | undefined,
    hops: number,
  ): Promise<Response> => {
    const url = requestUrl(input);
    const response = await networkFetch(input, { ...init, redirect: "manual" });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get("location");
    if (location === null) return response;
    const next = new URL(location, url).href;
    if (!isLoopback(next)) return refuse(next);
    if (init?.redirect === "manual") return response;
    if (init?.redirect === "error") throw new TypeError(`redirect to ${next} with redirect: error`);
    if (hops >= MAX_REDIRECTS) throw new TypeError(`too many redirects from ${url}`);
    const method = requestMethod(input, init);
    return loopbackFetch(next, followInit(response.status, method, init), hops + 1);
  };

  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    if (isLoopback(url)) return loopbackFetch(input, init, 0);
    const media = Object.hasOwn(FIXTURE_MEDIA, url) ? FIXTURE_MEDIA[url] : undefined;
    if (media !== undefined) {
      return Promise.resolve(fixtureMediaResponse(media, requestHeader(input, init, "range")));
    }
    if (Object.hasOwn(FIXTURE_JSON, url)) {
      return Promise.resolve(
        Response.json(FIXTURE_JSON[url], { headers: { "content-type": "application/json" } }),
      );
    }
    block(url);
    return Promise.reject(new BlockedRequestError(url));
  };
}
