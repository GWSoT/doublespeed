/**
 * The speed rules of SPEC §3.2 for a single video, as a pure state machine so they're unit
 * tested without a browser. The content script turns a `<video>` into a `VideoSnapshot`,
 * feeds it in on media events (`onMedia`) and on `ratechange` (`onRateChange`), and carries
 * out the returned `VideoAction`.
 */
import { commandedSpeed, type SpeedCommand } from './speed-commands';

/** `HTMLMediaElement.HAVE_METADATA`: duration and dimensions are known. */
export const HAVE_METADATA = 1;

/** A `ratechange` this soon after the user's own click or keypress is theirs (rule 3). */
export const USER_INPUT_WINDOW_MS = 1000;
/** More site resets than this within `RESET_WINDOW_MS` and we stop fighting (rule 4). */
export const RESET_LIMIT = 5;
export const RESET_WINDOW_MS = 10_000;
/** Events that read the speed we set, this soon after our write's own event, are ours whatever the input (rule 2). */
export const ECHO_WINDOW_MS = 100;

export interface VideoSnapshot {
  /**
   * Identifies the current source. The content script combines a per-video load counter
   * (bumped on every `loadstart`) with `currentSrc`, because reloading the same URL still
   * resets `playbackRate` to `defaultPlaybackRate`. Empty when nothing is loaded.
   */
  source: string;
  readyState: number;
  duration: number;
  playbackRate: number;
  /** `HTMLMediaElement.seeking`: the video is on its way to a new position. */
  seeking: boolean;
}

/**
 * - `waiting`: no source or no metadata yet.
 * - `applied`: the rules are in force for this source.
 * - `live`: a live video, left alone for good.
 * - `yielded`: the site kept resetting the speed, so we stopped fighting this source.
 */
export type VideoStatus = 'waiting' | 'applied' | 'live' | 'yielded';

export interface VideoState {
  source: string;
  status: VideoStatus;
  /**
   * The speed this source had before we changed it; `null` until we do. For a video held when
   * its source loaded, the speed the site let go with.
   */
  rateBefore: number | null;
  /** When the rules took over this source. Input before this can't be a speed choice. */
  appliedAt: number | null;
  /** The user's in-the-moment speed for this source (SPEC §3.1 "override"). */
  override: number | null;
  /**
   * The speeds we set whose `ratechange` hasn't arrived yet, oldest first (rule 2). Each write
   * queues its own event, and every event reads the current speed, so two quick writes give
   * two events that both read the last one.
   */
  expected: readonly number[];
  /**
   * The speed of our last write, once every write has had its event, with when that event was
   * counted and the latest input at that time. Events that read the same speed within
   * `ECHO_WINDOW_MS` are ours too, arriving late: the page's own events, waiting ahead of ours,
   * were counted in its place (a page that writes several speeds in one go queues an event for
   * each, and all of them read the last). So is one event after that, on a busy page, while no
   * newer input could have chosen the speed. Only while that speed is still the target, and
   * never on a held video.
   */
  echoed: { rate: number; at: number; inputAt: number | null } | null;
  /** When we undid recent site resets, for the back-off. */
  resets: readonly number[];
  /**
   * A hold (SPEC §3.1): the site has stopped the video with a speed of 0. `'input'` when it
   * began right after the user's input (a press on a seek bar) or our controls first saw it,
   * `'site'` otherwise, and `null` when the video isn't held.
   */
  hold: 'input' | 'site' | null;
  /**
   * The input last read as a seek rather than a speed choice: it began a hold, or the change
   * after it came with a seek. One input accounts for one such change.
   */
  seekInputAt: number | null;
}

export type VideoAction = { kind: 'none' } | { kind: 'set-rate'; rate: number };

export interface Step {
  state: VideoState;
  action: VideoAction;
}

const NONE: VideoAction = { kind: 'none' };

/** A live video: one whose duration is unbounded (SPEC §3.1). */
export function isLive(snap: Pick<VideoSnapshot, 'duration'>): boolean {
  return snap.duration === Infinity;
}

/** The speed a video under the rules should be playing at: its override, else the default. */
export function targetSpeed(state: VideoState, defaultSpeed: number): number {
  return state.override ?? defaultSpeed;
}

function fresh(source: string, status: VideoStatus): VideoState {
  return {
    source,
    status,
    rateBefore: null,
    appliedAt: null,
    override: null,
    expected: [],
    echoed: null,
    resets: [],
    hold: null,
    seekInputAt: null,
  };
}

function setRate(state: VideoState, rate: number): Step {
  return { state: { ...state, expected: [...state.expected, rate], echoed: null }, action: { kind: 'set-rate', rate } };
}

/**
 * Rule 1. Called on discovery and on every media event that can change the answer
 * (`loadstart`, `loadedmetadata`, `durationchange`, `play`): applies the default speed once
 * per source, after metadata, and leaves live videos alone.
 */
export function onMedia(prev: VideoState | undefined, snap: VideoSnapshot, now: number, defaultSpeed: number): Step {
  const sameSource = prev !== undefined && prev.source === snap.source;

  if (sameSource && (prev.status === 'live' || prev.status === 'yielded')) return { state: prev, action: NONE };

  if (sameSource && prev.status === 'applied') {
    // A source can turn out to be live after we sped it up (an MSE stream whose duration
    // becomes Infinity). Put back the speed it had and leave it alone from then on.
    if (!isLive(snap)) return { state: prev, action: NONE };
    const live: VideoState = { ...prev, status: 'live' };
    return prev.rateBefore !== null && snap.playbackRate !== prev.rateBefore
      ? setRate(live, prev.rateBefore)
      : { state: live, action: NONE };
  }

  // A new source, or one still waiting for metadata.
  if (!snap.source || snap.readyState < HAVE_METADATA) return { state: fresh(snap.source, 'waiting'), action: NONE };
  if (isLive(snap)) return { state: fresh(snap.source, 'live'), action: NONE };

  const taken: VideoState = { ...fresh(snap.source, 'applied'), appliedAt: now };
  // Held from the start (Facebook loads its videos at 0): the default waits for the release,
  // which also brings the speed to remember, the site's own.
  if (snap.playbackRate === 0) return { state: { ...taken, hold: 'site' }, action: NONE };
  const applied: VideoState = { ...taken, rateBefore: snap.playbackRate };
  return snap.playbackRate === defaultSpeed ? { state: applied, action: NONE } : setRate(applied, defaultSpeed);
}

/**
 * Rule 6, a new default speed (`from` → `to`): moves a video the rules are applying to, unless
 * the user chose its speed (an override wins over the default for that source).
 *
 * A video at neither the old default nor the speed we just set has a `ratechange` on its way
 * that we haven't seen: the user's pick, or a site reset. That video is left for rules 3–4,
 * which settle it against the new default when the event arrives. Moving it now would turn
 * the user's pick into a pick of the new default.
 */
export function onDefaultChange(prev: VideoState, snap: VideoSnapshot, from: number, to: number): Step {
  if (prev.status !== 'applied' || prev.source !== snap.source || prev.override !== null) {
    return { state: prev, action: NONE };
  }
  const rate = snap.playbackRate;
  if (rate === to || (rate !== from && rate !== prev.expected.at(-1))) return { state: prev, action: NONE };
  // A video still marked as held here has been let go to the old default, with that event on
  // its way: this write settles the release, so the event is no longer the end of a hold.
  const state: VideoState = prev.hold === null ? prev : { ...prev, hold: null, rateBefore: prev.rateBefore ?? rate };
  return setRate(state, to);
}

/**
 * Rule 6, the page site turned off: puts back the speed the video had before we changed it.
 * The rules stop there; the caller drops the state, and turning the site back on starts the
 * video over at rule 1, as a video seen for the first time.
 */
export function onDisable(prev: VideoState, snap: VideoSnapshot): VideoAction {
  if (prev.status !== 'applied' || prev.source !== snap.source || prev.rateBefore === null) return NONE;
  return snap.playbackRate === prev.rateBefore ? NONE : { kind: 'set-rate', rate: prev.rateBefore };
}

/**
 * Rule 5, our controls (a shortcut or the popup's −/+): the commanded speed becomes the video's
 * override, as a choice made in the site's own menu would. A source the site had worn us down
 * on is taken back, since the user asked for a speed. `null` when the rules don't cover the
 * video: no source or metadata yet, or a live video.
 */
export function onControl(
  prev: VideoState | undefined,
  snap: VideoSnapshot,
  command: SpeedCommand,
  defaultSpeed: number,
): (Step & { speed: number }) | null {
  if (!prev || prev.source !== snap.source || (prev.status !== 'applied' && prev.status !== 'yielded')) return null;
  // A held video stays held: the command counts from the speed the video is going back to,
  // and the new override arrives when the site lets go. The video's own speed tells of a hold
  // the rules haven't seen begin (on a source they had yielded, or with its `ratechange` still
  // on its way). The user just asked for a speed, so that hold's release isn't counted.
  const held = prev.hold !== null || snap.playbackRate === 0;
  const speed = commandedSpeed(command, held ? targetSpeed(prev, defaultSpeed) : snap.playbackRate, defaultSpeed);
  const hold = prev.hold ?? (held ? 'input' : null);
  // A hold first seen here has no input recorded yet: its own event, or its release, brings it.
  const seekInputAt = prev.hold === null && held ? null : prev.seekInputAt;
  const state: VideoState = { ...prev, status: 'applied', override: speed, resets: [], hold, seekInputAt };
  const step = held || snap.playbackRate === speed ? { state, action: NONE } : setRate(state, speed);
  return { ...step, speed };
}

/**
 * Rules 2–4 and the holds, on `ratechange`. `lastInputAt` is the time of the latest trusted
 * `pointerdown` or `keydown` in the video's frame, on the same clock as `now`.
 */
export function onRateChange(
  prev: VideoState,
  snap: VideoSnapshot,
  now: number,
  lastInputAt: number | null,
  defaultSpeed: number,
): Step {
  if (prev.status !== 'applied' || prev.source !== snap.source) return { state: prev, action: NONE };
  const rate = snap.playbackRate;

  // Rule 2: the echo of one of our own changes. The video is still at the last speed we set,
  // so this event is one of ours; it accounts for the oldest write still waiting.
  if (prev.expected.length > 0 && rate === prev.expected.at(-1)) {
    const expected = prev.expected.slice(1);
    const echoed = expected.length === 0 ? { rate, at: now, inputAt: lastInputAt } : null;
    return { state: { ...prev, expected, echoed }, action: NONE };
  }
  // Our own echo, late: nothing changed, so there's nothing to choose and nothing to undo.
  // Never on a held video: we don't write to one, so its next event is the site letting go.
  // Nor at a speed that is no longer the target: that one needs undoing, whoever set it.
  const echoed = prev.hold === null && rate === targetSpeed(prev, defaultSpeed) ? prev.echoed : null;
  if (echoed !== null && rate === echoed.rate) {
    if (now - echoed.at <= ECHO_WINDOW_MS) return { state: prev, action: NONE };
    // Later than that, one more: a menu's pick of this very speed queues two events. The two
    // can't be told apart, so a player that lets go with three writes at once, on a page busy
    // enough to hold two of our events up this long, still gets an override equal to the target.
    if (lastInputAt === echoed.inputAt) return { state: { ...prev, echoed: null }, action: NONE };
  }
  // Someone else changed the speed after our writes: what's left of them can't be told apart.
  const state: VideoState = { ...prev, expected: [], echoed: null };

  // The input must come after the rules took over this source: a click on "next video" lands
  // before the new source loads, so the site's reset that follows it isn't mistaken for a
  // choice (ROADMAP risk 1).
  const afterInput =
    lastInputAt !== null &&
    prev.appliedAt !== null &&
    lastInputAt >= prev.appliedAt &&
    now - lastInputAt <= USER_INPUT_WINDOW_MS;

  /** Input not yet read as a seek: what follows it is the user's doing. */
  const freshInput = afterInput && lastInputAt !== state.seekInputAt;

  /**
   * The input that began the user's hold is the seek's. A hold our controls saw first has none
   * recorded: whichever event shows it first brings it.
   */
  const heldInputAt =
    state.hold === 'input' && state.seekInputAt === null && freshInput ? lastInputAt : state.seekInputAt;

  // A hold begins: the site stopped the video (Facebook does while the pointer is down on its
  // seek bar). No menu offers 0, so it's never the user's choice, and undoing it would play
  // the video under their finger.
  if (rate === 0) {
    // Already held: a hold our controls saw first learns here which input began it.
    if (state.hold !== null) return { state: { ...state, seekInputAt: heldInputAt }, action: NONE };
    return {
      state: freshInput ? { ...state, hold: 'input', seekInputAt: lastInputAt } : { ...state, hold: 'site' },
      action: NONE,
    };
  }

  // A hold ends: the site put back its own speed, which is no choice either, however soon
  // after the input. The video goes back to its target speed.
  if (state.hold !== null) {
    const released: VideoState = {
      ...state,
      hold: null,
      rateBefore: state.rateBefore ?? rate,
      seekInputAt: heldInputAt,
    };
    // The user's scrub can't loop, so it doesn't count towards the back-off: seeking again
    // and again must never cost the default. Nor does the release of a video held since its
    // source loaded, which is rule 1 arriving late. Any other hold of the site's is rule 4's.
    const uncounted = state.hold === 'input' || state.rateBefore === null;
    return uncounted ? toTarget(released, rate, defaultSpeed) : undoReset(released, rate, now, defaultSpeed);
  }

  // Input already read as a seek can't be a choice as well: whatever else follows it (a second
  // write of the site's once the seek is done, our own echo arriving late) is rule 4's.
  if (freshInput) {
    // Rule 3: the user's change.
    if (!snap.seeking) return { state: { ...state, override: rate }, action: NONE };
    // The change came with a seek, so the input moved the playhead and the speed is the site's
    // (a press and release too quick for the hold between them to be seen). Like the end of
    // a hold: back to the target, uncounted, once per input.
    return toTarget({ ...state, seekInputAt: lastInputAt }, rate, defaultSpeed);
  }

  return undoReset(state, rate, now, defaultSpeed);
}

function toTarget(state: VideoState, rate: number, defaultSpeed: number): Step {
  const target = targetSpeed(state, defaultSpeed);
  return rate === target ? { state, action: NONE } : setRate(state, target);
}

/** Rule 4: a site reset, undone unless the site keeps at it. */
function undoReset(state: VideoState, rate: number, now: number, defaultSpeed: number): Step {
  if (rate === targetSpeed(state, defaultSpeed)) return { state, action: NONE };
  const resets = [...state.resets.filter((at) => now - at < RESET_WINDOW_MS), now];
  if (resets.length > RESET_LIMIT) return { state: { ...state, status: 'yielded', resets }, action: NONE };
  return toTarget({ ...state, resets }, rate, defaultSpeed);
}
