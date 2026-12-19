// The League client's own rank-up clips as the login loader: the account's
// emblem forms in light, rests with a shine every few seconds while the login
// works, and bursts into light when it succeeds. The clips come from League's
// files on this PC (http://lacache.localhost/x-ranked/...); without them the
// island keeps its usual loader.

import { reducedMotion } from "./dom";
import { normalizeTier } from "./ranks";

/** Seconds into each "to" clip where the emblem rests, just before its closing shine. */
const REST: Record<string, number> = {
  Iron: 4.17, Bronze: 4.03, Silver: 4.03, Gold: 4.37, Platinum: 4.83,
  Emerald: 4.83, Diamond: 5.23, Master: 5.97, Grandmaster: 5.83, Challenger: 6.03,
};
/** Time between two shines while the login waits. */
const SHINE_EVERY = 3200;
/** The burst clip holds the emblem still until here, then breaks it into light (about 0.8 s). */
const BURST_FROM = 1.5;
const BURST_MS = 900;

const clips = new Map<string, Promise<string | null>>();

function clip(name: string): Promise<string | null> {
  let url = clips.get(name);
  if (!url) {
    // A blob can be seeked freely (the picture scheme sends no byte ranges).
    url = fetch(`http://lacache.localhost/x-ranked/${name}.webm`)
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => (blob && blob.size ? URL.createObjectURL(blob) : null))
      .catch(() => null);
    clips.set(name, url);
  }
  return url;
}

export interface RankEmblem {
  element: HTMLElement;
  /** Plays the burst; resolves when the emblem is gone. */
  succeed(): Promise<void>;
  /** The emblem dims and stops. */
  fail(): void;
  stop(): void;
}

function video(url: string): HTMLVideoElement {
  const element = document.createElement("video");
  element.muted = true;
  element.playsInline = true;
  element.preload = "auto";
  element.disablePictureInPicture = true;
  element.src = url;
  return element;
}

/** Calls `then` once the video reaches `time` (checked every frame). */
function at(element: HTMLVideoElement, time: number, then: () => void): () => void {
  let live = true;
  const check = () => {
    if (!live) return;
    if (element.currentTime >= time || element.ended) {
      live = false;
      then();
    } else element.requestVideoFrameCallback(check);
  };
  element.requestVideoFrameCallback(check);
  return () => (live = false);
}

/** The emblem for a ranked tier, or null (unranked, no League, clip missing). */
export async function rankEmblem(rawTier: string): Promise<RankEmblem | null> {
  const tier = normalizeTier(rawTier);
  const rest = REST[tier];
  if (rest === undefined) return null;
  const key = tier.toLowerCase();
  const url = await clip(`tier-promotion-to-${key}`);
  if (!url) return null;
  // The burst is loaded now (hidden) so it starts the moment the login succeeds.
  const burstUrl = key === "challenger" ? Promise.resolve(null) : clip(`tier-promotion-from-${key}`);
  let second: HTMLVideoElement | null = null;
  void burstUrl.then((burst) => {
    if (!burst) return;
    second = video(burst);
    second.classList.add("is-burst", "is-hidden");
    second.currentTime = BURST_FROM;
    element.append(second);
  });

  const element = document.createElement("span");
  element.className = `rank-emblem tier-${key}`;
  element.setAttribute("aria-hidden", "true");
  const main = video(url);
  element.append(main);

  let stopped = false;
  let timer = 0;
  let cancelWait: () => void = () => undefined;
  const settle = () => {
    main.pause();
    main.currentTime = rest;
  };
  const shine = () => {
    if (stopped) return;
    main.currentTime = rest;
    void main.play().catch(() => undefined);
    cancelWait = at(main, main.duration - 0.04, () => {
      settle();
      timer = window.setTimeout(shine, SHINE_EVERY);
    });
  };

  if (reducedMotion()) {
    main.currentTime = rest;
  } else {
    // Forms in light once, then rests and shines now and then.
    void main.play().catch(() => settle());
    cancelWait = at(main, rest, () => {
      settle();
      timer = window.setTimeout(shine, SHINE_EVERY / 2);
    });
  }

  const stop = () => {
    stopped = true;
    window.clearTimeout(timer);
    cancelWait();
  };

  return {
    element,
    stop,
    fail() {
      stop();
      settle();
      element.classList.add("is-failed");
    },
    async succeed() {
      stop();
      const burst = second as HTMLVideoElement | null;
      if (!burst || reducedMotion()) {
        element.classList.add("is-gone");
        await new Promise((resolve) => window.setTimeout(resolve, 420));
        return;
      }
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        burst.addEventListener("ended", done, { once: true });
        burst.addEventListener("error", done, { once: true });
        window.setTimeout(done, BURST_MS + 800);
        // The burst starts on the very frame the resting emblem shows: swap on its first frame.
        burst.requestVideoFrameCallback(() => {
          burst.classList.remove("is-hidden");
          main.classList.add("is-hidden");
        });
        void burst.play().catch(done);
      });
      element.classList.add("is-gone");
    },
  };
}
