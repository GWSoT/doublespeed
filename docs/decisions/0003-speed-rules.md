# ADR-0003 — Every video starts at the default speed; the user's change wins for that video

- **Status:** accepted
- **Date:** 2026-11-16
- **Deciders:** Nazar (grilling rounds 1 Q4–Q8, 2 Q1–Q2, 3 Q6)
- **Phase:** 0

## Context

Sites change `playbackRate` themselves (YouTube resets to 1× on every video and around ads), and
users change it through site menus. `ratechange` doesn't say who did it.

## Options considered

| Option | Consequence if chosen |
|---|---|
| Enforce the default always | Fights the user's own choice. |
| **Apply per source; respect user changes, undo site resets** | The default holds across videos, the user's in-the-moment choice wins, sites can't silently reset it. Needs a heuristic to tell users from sites. |
| Sticky: the last chosen speed becomes the default | Surprising; one slow tutorial changes everything after it. |

## Decision

The rules in SPEC §3.2. In short:
- Only `<video>`, never `<audio>`.
- No rules for "decorative" videos.
- Live videos (`duration === Infinity`) are left alone, even when rewound.
- The default speed applies on every new source.
- A change within ~1 s of a trusted click or keypress becomes that video's override, but only if the input came after the default was applied to the current source.
- Any other change is a site reset and is undone, with a back-off so we never loop.
  - *Amended 2026-12-02:* a speed of 0 is a hold, not a speed. Facebook holds a reel at 0 while the pointer is down on its seek bar and sets 1× on release, both within the input window, so a seek was read as choosing 1×, and a drag longer than the window left the reel stopped at 0. A hold is now left alone and never becomes the override, and the speed the site sets when it lets go is put back to the target speed. A change that arrives while the video is seeking isn't a choice either: a press and release can be too quick for the hold between them to be seen. Neither counts towards the back-off after the user's own input, once per input.
- The default speed is one global setting: 2× on install, 0.25×–4× in 0.25 steps.
- Settings changes apply to open tabs immediately.

## Consequences

**Enables** — a predictable rule users can learn: "new video, 2×; I changed it, it stays".

**Costs** — the input window is a heuristic. A site reset that follows an unrelated click on the
same source within a second is read as the user's choice. The worst case, clicking "next video",
is handled: input before the current source was sped up never counts (ROADMAP risk 1). Since the
2026-12-02 amendment, a speed picked in a site's menu while the video is still seeking is read as
the site's and undone; picking it again once the seek is over sticks.

**Binds** — per-video state is in memory only; overrides never sync or survive a reload.

## Revisit when

Testing on real sites shows the input-window heuristic misreading resets often enough to annoy.
