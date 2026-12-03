import { describe, expect, it } from 'vitest';
import {
  onControl,
  onDefaultChange,
  onDisable,
  onMedia,
  onRateChange,
  RESET_LIMIT,
  RESET_WINDOW_MS,
  USER_INPUT_WINDOW_MS,
  type VideoSnapshot,
  type VideoState,
} from './speed-rules';

const DEFAULT = 2;
const SOURCE = '1|https://example.com/a.webm';

function snap(overrides: Partial<VideoSnapshot> = {}): VideoSnapshot {
  return { source: SOURCE, readyState: 4, duration: 30, playbackRate: 1, seeking: false, ...overrides };
}

/** Feeds snapshots through `onMedia` the way the content script does, returning every step. */
function media(...snaps: VideoSnapshot[]) {
  let state: VideoState | undefined;
  return snaps.map((s, i) => {
    const step = onMedia(state, s, i * 10, DEFAULT);
    state = step.state;
    return step;
  });
}

/** A video the rules have just sped up at t=0, with our own `ratechange` echo absorbed. */
function appliedAt2(): VideoState {
  const applied = onMedia(undefined, snap(), 0, DEFAULT).state;
  return onRateChange(applied, snap({ playbackRate: DEFAULT }), 5, null, DEFAULT).state;
}

describe('onMedia (rule 1: new source)', () => {
  it('waits while a video has no source', () => {
    const [step] = media(snap({ source: '', readyState: 0, duration: NaN }));
    expect(step!.action).toEqual({ kind: 'none' });
    expect(step!.state.status).toBe('waiting');
  });

  it('waits for metadata, then applies the default speed', () => {
    const [before, after] = media(snap({ readyState: 0, duration: NaN }), snap());
    expect(before!.action).toEqual({ kind: 'none' });
    expect(after!.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(after!.state).toMatchObject({ status: 'applied', rateBefore: 1, appliedAt: 10, expected: [DEFAULT] });
  });

  it('remembers the speed the source had before we changed it', () => {
    const [step] = media(snap({ playbackRate: 1.25 }));
    expect(step!.state.rateBefore).toBe(1.25);
  });

  it('applies once per source', () => {
    const [, again] = media(snap(), snap({ playbackRate: DEFAULT }));
    expect(again!.action).toEqual({ kind: 'none' });
  });

  it('applies again when the source changes, or the same URL loads again', () => {
    const [, next] = media(snap(), snap({ source: '2|https://example.com/b.webm' }));
    const [, reload] = media(snap(), snap({ source: '2|https://example.com/a.webm' }));
    expect(next!.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(reload!.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
  });

  it('starts a new source without the previous one’s override or resets', () => {
    const overridden = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 100, 90, DEFAULT).state;
    const next = onMedia(overridden, snap({ source: '2|https://example.com/b.webm' }), 200, DEFAULT);
    expect(next.state).toMatchObject({ override: null, resets: [], appliedAt: 200 });
    expect(next.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
  });

  it('does nothing when the video is already at the default speed', () => {
    const [step] = media(snap({ playbackRate: DEFAULT }));
    expect(step!.action).toEqual({ kind: 'none' });
    expect(step!.state).toMatchObject({ status: 'applied', expected: [] });
  });

  it('leaves a live video alone, whatever its speed does', () => {
    const [first, later] = media(snap({ duration: Infinity }), snap({ duration: Infinity, playbackRate: 1.5 }));
    expect(first!.state.status).toBe('live');
    expect(first!.action).toEqual({ kind: 'none' });
    expect(later!.action).toEqual({ kind: 'none' });
  });

  it('restores the earlier speed when a source turns out to be live', () => {
    const [, turnsLive] = media(snap(), snap({ duration: Infinity, playbackRate: DEFAULT }));
    expect(turnsLive!.action).toEqual({ kind: 'set-rate', rate: 1 });
    expect(turnsLive!.state.status).toBe('live');
  });
});

describe('onRateChange', () => {
  it('rule 2: ignores the echo of our own change', () => {
    const applied = onMedia(undefined, snap(), 0, DEFAULT).state;
    const step = onRateChange(applied, snap({ playbackRate: DEFAULT }), 5, null, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state).toMatchObject({ expected: [], override: null, resets: [] });
  });

  it('rule 3: a change right after the user’s input becomes the override', () => {
    const step = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 1000, 900, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(1.5);
  });

  it('rule 3: input older than the window doesn’t count', () => {
    const step = onRateChange(appliedAt2(), snap({ playbackRate: 1 }), 5000, 5000 - USER_INPUT_WINDOW_MS - 1, DEFAULT);
    expect(step.state.override).toBeNull();
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
  });

  it('rule 3: input from before the rules took over the source doesn’t count (the "next video" race)', () => {
    // Clicked "next" at t=-200; the new source was sped up at t=0; the site reset it at t=100.
    const step = onRateChange(appliedAt2(), snap({ playbackRate: 1 }), 100, -200, DEFAULT);
    expect(step.state.override).toBeNull();
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
  });

  it('rule 4: undoes a site reset with no user input', () => {
    const step = onRateChange(appliedAt2(), snap({ playbackRate: 1 }), 100, null, DEFAULT);
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(step.state).toMatchObject({ expected: [DEFAULT], resets: [100] });
  });

  it('rule 4: puts back the user’s override, not the default, after a site reset', () => {
    const overridden = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 1000, 900, DEFAULT).state;
    const step = onRateChange(overridden, snap({ playbackRate: 1 }), 5000, 900, DEFAULT);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 1.5 });
  });

  it('rule 4: accepts a site change that lands on the target speed', () => {
    const applied = onMedia(undefined, snap(), 0, DEFAULT).state;
    const step = onRateChange({ ...applied, expected: [] }, snap({ playbackRate: DEFAULT }), 50, null, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.resets).toEqual([]);
  });

  it(`rule 4: stops fighting after more than ${RESET_LIMIT} resets in ${RESET_WINDOW_MS / 1000} s`, () => {
    let state = appliedAt2();
    const actions = [];
    for (let i = 1; i <= RESET_LIMIT + 1; i++) {
      const reset = onRateChange(state, snap({ playbackRate: 1 }), i * 100, null, DEFAULT);
      actions.push(reset.action.kind);
      // Absorb our echo, as the next ratechange would.
      state = onRateChange(reset.state, snap({ playbackRate: DEFAULT }), i * 100 + 1, null, DEFAULT).state;
    }
    expect(actions).toEqual([...Array<string>(RESET_LIMIT).fill('set-rate'), 'none']);
    expect(state.status).toBe('yielded');
    expect(onMedia(state, snap({ playbackRate: 1 }), 2000, DEFAULT).action).toEqual({ kind: 'none' });
  });

  it('rule 4: resets spread wider than the window never trigger the back-off', () => {
    let state = appliedAt2();
    for (let i = 1; i <= RESET_LIMIT * 3; i++) {
      const reset = onRateChange(state, snap({ playbackRate: 1 }), i * RESET_WINDOW_MS, null, DEFAULT);
      expect(reset.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
      state = onRateChange(reset.state, snap({ playbackRate: DEFAULT }), i * RESET_WINDOW_MS + 1, null, DEFAULT).state;
    }
    expect(state.status).toBe('applied');
  });

  it('ignores rate changes before the rules apply, on live videos and after yielding', () => {
    for (const status of ['waiting', 'live', 'yielded'] as const) {
      const state: VideoState = { ...appliedAt2(), status };
      expect(onRateChange(state, snap({ playbackRate: 1 }), 100, null, DEFAULT).action).toEqual({ kind: 'none' });
    }
  });
});

describe('holds: a speed of 0 is the site stopping the video, not a speed', () => {
  /** The user presses on a seek bar at `at`; the site holds the video 5 ms later. */
  function scrubStart(state: VideoState, at: number): VideoState {
    const step = onRateChange(state, snap({ playbackRate: 0 }), at + 5, at, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    return step.state;
  }
  /** The site lets go with its own speed (1×) at `at`; `inputAt` is the press that began the scrub. */
  const release = (state: VideoState, at: number, inputAt: number | null) =>
    onRateChange(state, snap({ playbackRate: 1 }), at, inputAt, DEFAULT);

  it('a hold right after the user’s input is neither their choice nor undone', () => {
    const held = scrubStart(appliedAt2(), 1000);
    expect(held).toMatchObject({ override: null, resets: [] });
  });

  it('the release after a quick click goes back to the default, not to the site’s 1×', () => {
    const step = release(scrubStart(appliedAt2(), 1000), 1080, 1000);
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(step.state.override).toBeNull();
  });

  it('the release after a long drag goes back to the default too, not to 0', () => {
    const step = release(scrubStart(appliedAt2(), 1000), 1000 + USER_INPUT_WINDOW_MS + 800, 1000);
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(step.state.override).toBeNull();
  });

  it('the release goes back to the user’s override when they have one', () => {
    const overridden = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 500, 450, DEFAULT).state;
    const step = release(scrubStart(overridden, 3000), 3080, 3000);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 1.5 });
    expect(step.state.override).toBe(1.5);
  });

  it('a release that lands on the target speed needs nothing', () => {
    const held = scrubStart(appliedAt2(), 1000);
    const step = onRateChange(held, snap({ playbackRate: DEFAULT }), 1080, 1000, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBeNull();
  });

  it('after the release, a speed the user picks is their choice again', () => {
    let state = release(scrubStart(appliedAt2(), 1000), 1080, 1000).state;
    state = onRateChange(state, snap({ playbackRate: DEFAULT }), 1081, 1000, DEFAULT).state; // our echo
    const step = onRateChange(state, snap({ playbackRate: 1.5 }), 5050, 5000, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(1.5);
  });

  it('scrubbing again and again never triggers the back-off', () => {
    let state = appliedAt2();
    for (let i = 1; i <= RESET_LIMIT * 3; i++) {
      const at = i * 300;
      const step = release(scrubStart(state, at), at + 80, at);
      expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
      state = onRateChange(step.state, snap({ playbackRate: DEFAULT }), at + 81, at, DEFAULT).state; // our echo
    }
    expect(state).toMatchObject({ status: 'applied', resets: [] });
  });

  it('a click too quick for the hold to be seen: the 1× that comes with the seek isn’t a choice', () => {
    // Press and release in one go: both of the site's events read its last write, 1×.
    const first = onRateChange(appliedAt2(), snap({ playbackRate: 1, seeking: true }), 1005, 1000, DEFAULT);
    expect(first.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(first.state).toMatchObject({ override: null, resets: [] });
    // The site's second event reads the speed we just set, and then our own echo arrives.
    const second = onRateChange(first.state, snap({ playbackRate: DEFAULT, seeking: true }), 1006, 1000, DEFAULT);
    const echo = onRateChange(second.state, snap({ playbackRate: DEFAULT }), 1007, 1000, DEFAULT);
    for (const step of [second, echo]) {
      expect(step.action).toEqual({ kind: 'none' });
      expect(step.state).toMatchObject({ override: null, resets: [], status: 'applied' });
    }
  });

  it('one input covers one seek: a second change with the same seek is an ordinary site reset', () => {
    const first = onRateChange(appliedAt2(), snap({ playbackRate: 1, seeking: true }), 1005, 1000, DEFAULT);
    const echoed = onRateChange(first.state, snap({ playbackRate: DEFAULT, seeking: true }), 1006, 1000, DEFAULT).state;
    const again = onRateChange(echoed, snap({ playbackRate: 1, seeking: true }), 1050, 1000, DEFAULT);
    expect(again.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(again.state.resets).toEqual([1050]);
  });

  it('a speed picked while nothing is seeking is still the user’s choice', () => {
    const step = onRateChange(appliedAt2(), snap({ playbackRate: 1 }), 1005, 1000, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(1);
  });

  it('a hold with no input is left alone, and its release is an ordinary site reset', () => {
    const held = onRateChange(appliedAt2(), snap({ playbackRate: 0 }), 4000, null, DEFAULT);
    expect(held.action).toEqual({ kind: 'none' });
    const step = release(held.state, 4500, null);
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(step.state.resets).toEqual([4500]);
  });

  it('one input covers one hold: a site that holds and lets go in a loop is still backed off from', () => {
    let state = appliedAt2();
    const actions = [];
    for (let i = 0; i <= RESET_LIMIT + 1; i++) {
      const at = 1000 + i * 20;
      state = onRateChange(state, snap({ playbackRate: 0 }), at, 1000, DEFAULT).state;
      const step = release(state, at + 5, 1000);
      actions.push(step.action.kind);
      state = onRateChange(step.state, snap({ playbackRate: DEFAULT }), at + 6, 1000, DEFAULT).state; // our echo
    }
    // The first release is the user's scrub; the next RESET_LIMIT are undone; then we stop.
    expect(actions).toEqual([...Array<string>(RESET_LIMIT + 1).fill('set-rate'), 'none']);
    expect(state.status).toBe('yielded');
  });

  it('a video held still when its source loads gets the default at the release', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    expect(loaded!.action).toEqual({ kind: 'none' });
    expect(loaded!.state).toMatchObject({ status: 'applied', rateBefore: null });
    const step = onRateChange(loaded!.state, snap({ playbackRate: 1 }), 20, null, DEFAULT);
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    // The speed to put back when the site is turned off is the site's own, not the hold's 0.
    expect(step.state.rateBefore).toBe(1);
    // Rule 1 arriving late, not a site reset: it leaves the reset limit whole.
    expect(step.state.resets).toEqual([]);
    expect(onDisable(step.state, snap({ playbackRate: DEFAULT }))).toEqual({ kind: 'set-rate', rate: 1 });
  });

  it('turning the site off during a hold made at load leaves the video to the site', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    expect(onDisable(loaded!.state, snap({ playbackRate: 0 }))).toEqual({ kind: 'none' });
  });

  it('our controls leave a held video held: the new override arrives at the release', () => {
    const held = scrubStart(appliedAt2(), 1000);
    // Counted from the speed the video is going back to, not from the hold's 0.
    const control = onControl(held, snap({ playbackRate: 0 }), 'speed-up', DEFAULT)!;
    expect(control.speed).toBe(2.25);
    expect(control.action).toEqual({ kind: 'none' });
    const step = release(control.state, 1400, 1000);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 2.25 });
    expect(step.state.override).toBe(2.25);
  });

  it('our controls during a hold made at load still leave the site its own speed to go back to', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    const control = onControl(loaded!.state, snap({ playbackRate: 0 }), 'toggle-speed', DEFAULT)!;
    expect(control.action).toEqual({ kind: 'none' });
    // The site lets go right after the shortcut's key press: not a choice of 1.5×.
    const step = onRateChange(control.state, snap({ playbackRate: 1.5 }), 20, 10, DEFAULT);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 1 });
    expect(step.state).toMatchObject({ override: 1, rateBefore: 1.5 });
    expect(onDisable(step.state, snap({ playbackRate: 1 }))).toEqual({ kind: 'set-rate', rate: 1.5 });
  });

  it('our controls on a yielded source that the site is holding wait for the release too', () => {
    const yielded: VideoState = { ...appliedAt2(), status: 'yielded' };
    const control = onControl(yielded, snap({ playbackRate: 0 }), 'speed-up', DEFAULT)!;
    expect(control.speed).toBe(2.25);
    expect(control.action).toEqual({ kind: 'none' });
    expect(control.state).toMatchObject({ status: 'applied', hold: 'input' });
    const step = release(control.state, 5000, null);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 2.25 });
  });

  it('our echo arriving late, after a release right after a click, isn’t a choice', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    // The player lets go with two writes in one go, right after a click: both events read 1×.
    const first = onRateChange(loaded!.state, snap({ playbackRate: 1 }), 20, 10, DEFAULT);
    expect(first.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    // Its second event reads the speed we just set and is taken for our echo; then ours arrives.
    const second = onRateChange(first.state, snap({ playbackRate: DEFAULT }), 21, 10, DEFAULT);
    const echo = onRateChange(second.state, snap({ playbackRate: DEFAULT }), 22, 10, DEFAULT);
    expect(echo.action).toEqual({ kind: 'none' });
    expect(echo.state).toMatchObject({ override: null, resets: [] });
  });

  it('a release in several writes at once: every event that reads our speed right after is ours', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    // The player lets go with three writes in one go, right after a click: three events read 1×.
    let state = onRateChange(loaded!.state, snap({ playbackRate: 1 }), 20, 10, DEFAULT).state;
    // The other two read the speed we set, and then our own event arrives.
    for (const at of [21, 22, 23]) {
      const step = onRateChange(state, snap({ playbackRate: DEFAULT }), at, 10, DEFAULT);
      expect(step.action).toEqual({ kind: 'none' });
      state = step.state;
    }
    expect(state).toMatchObject({ override: null, resets: [] });
  });

  it('our echo arriving long after, on a busy page, is still ours while no newer input could have chosen it', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    // The player lets go with two writes in one go, right after a click at 10.
    const first = onRateChange(loaded!.state, snap({ playbackRate: 1 }), 20, 10, DEFAULT);
    const second = onRateChange(first.state, snap({ playbackRate: DEFAULT }), 21, 10, DEFAULT);
    // Our own event is held up past the echo window; the click is still the latest input.
    const echo = onRateChange(second.state, snap({ playbackRate: DEFAULT }), 171, 10, DEFAULT);
    expect(echo.action).toEqual({ kind: 'none' });
    expect(echo.state).toMatchObject({ override: null, resets: [] });
  });

  it('a pick of the speed we just set, long after our echo and with the same press, is still a choice', () => {
    const [loaded] = media(snap({ playbackRate: 0 }));
    // A press on a menu at 10; the player lets go at 20, and our echo is counted at 21.
    let state = onRateChange(loaded!.state, snap({ playbackRate: 1 }), 20, 10, DEFAULT).state;
    state = onRateChange(state, snap({ playbackRate: DEFAULT }), 21, 10, DEFAULT).state;
    // The click picks 2× at 400, through a write of 1× and then the pick: two events read it.
    const first = onRateChange(state, snap({ playbackRate: DEFAULT }), 400, 10, DEFAULT);
    const second = onRateChange(first.state, snap({ playbackRate: DEFAULT }), 401, 10, DEFAULT);
    expect(second.action).toEqual({ kind: 'none' });
    expect(second.state.override).toBe(DEFAULT);
  });

  it('an echo of a speed that is no longer the target isn’t ours to ignore', () => {
    // The default became 1× while the site had the video at 1×, so nothing was written; the
    // site then puts back the 2× we had set, with no input.
    const step = onRateChange(appliedAt2(), snap({ playbackRate: DEFAULT }), 5000, null, 1);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 1 });
  });

  it('a release doesn’t swap the seek’s recorded press for a newer one: a pick with that press is a choice', () => {
    const held = scrubStart(appliedAt2(), 1000);
    // A press on a menu's 1.5× at 1900; the player lets go at 1950, before the click.
    let state = release(held, 1950, 1900).state;
    expect(state.seekInputAt).toBe(1000);
    state = onRateChange(state, snap({ playbackRate: DEFAULT }), 1951, 1900, DEFAULT).state; // our echo
    const step = onRateChange(state, snap({ playbackRate: 1.5 }), 2000, 1900, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(1.5);
  });

  it('a release of the site’s own hold doesn’t use up a click: the speed picked with it is a choice', () => {
    const held = onRateChange(appliedAt2(), snap({ playbackRate: 0 }), 4000, null, DEFAULT).state;
    // The press on a menu's 1.5× lands at 4400; the site happens to let go before the click.
    let state = release(held, 4450, 4400).state;
    state = onRateChange(state, snap({ playbackRate: DEFAULT }), 4451, 4400, DEFAULT).state; // our echo
    const step = onRateChange(state, snap({ playbackRate: 1.5 }), 4500, 4400, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(1.5);
  });

  it('our controls before a scrub’s hold is seen: its release is uncounted and can’t replace the command', () => {
    // The press on the seek bar is at 1000; our command arrives before the hold's own event.
    // (A shortcut is the browser's, so the page sees no key press: the press stays the last input.)
    const control = onControl(appliedAt2(), snap({ playbackRate: 0 }), 'speed-up', DEFAULT)!;
    expect(control.action).toEqual({ kind: 'none' });
    expect(control.state.hold).toBe('input');
    // The site lets go before either event is read: both read its 1×, right after the press.
    const first = onRateChange(control.state, snap({ playbackRate: 1 }), 1015, 1000, DEFAULT);
    expect(first.action).toEqual({ kind: 'set-rate', rate: 2.25 });
    expect(first.state).toMatchObject({ override: 2.25, resets: [] });
    const second = onRateChange(first.state, snap({ playbackRate: 2.25 }), 1016, 1000, DEFAULT);
    const echo = onRateChange(second.state, snap({ playbackRate: 2.25 }), 1017, 1000, DEFAULT);
    expect(echo.action).toEqual({ kind: 'none' });
    expect(echo.state).toMatchObject({ override: 2.25, resets: [] });
    // The press was the seek's: the player's 1× once more when the seek is done is a site reset.
    const again = onRateChange(echo.state, snap({ playbackRate: 1 }), 1300, 1000, DEFAULT);
    expect(again.action).toEqual({ kind: 'set-rate', rate: 2.25 });
    expect(again.state.override).toBe(2.25);
  });

  it('a release back to the speed we just set still ends a hold our controls saw first', () => {
    // Our echo of 2× was counted at 5. The site holds the video, our command sees the 0, and the
    // site lets go back to 2×, all before any of those events is read.
    const control = onControl(appliedAt2(), snap({ playbackRate: 0 }), 'speed-up', DEFAULT)!;
    const step = onRateChange(control.state, snap({ playbackRate: DEFAULT }), 40, null, DEFAULT);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 2.25 });
    expect(step.state).toMatchObject({ hold: null, override: 2.25 });
  });

  it('a hold our controls saw first learns its input from the hold’s own event', () => {
    const control = onControl(appliedAt2(), snap({ playbackRate: 0 }), 'speed-up', DEFAULT)!;
    const held = onRateChange(control.state, snap({ playbackRate: 0 }), 1015, 1000, DEFAULT).state;
    expect(held).toMatchObject({ hold: 'input', seekInputAt: 1000 });
    let state = release(held, 1400, 1000).state;
    state = onRateChange(state, snap({ playbackRate: 2.25 }), 1401, 1000, DEFAULT).state; // our echo
    const again = onRateChange(state, snap({ playbackRate: 1 }), 1600, 1000, DEFAULT);
    expect(again.action).toEqual({ kind: 'set-rate', rate: 2.25 });
    expect(again.state.override).toBe(2.25);
  });

  it('input read as a seek isn’t read as a choice afterwards: a later write of the site’s is a site reset', () => {
    let state = release(scrubStart(appliedAt2(), 1000), 1080, 1000).state;
    state = onRateChange(state, snap({ playbackRate: DEFAULT }), 1081, 1000, DEFAULT).state; // our echo
    // The player writes its 1× once more when the seek is done, still within the input window.
    const step = onRateChange(state, snap({ playbackRate: 1 }), 1300, 1000, DEFAULT);
    expect(step.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(step.state).toMatchObject({ override: null, resets: [1300] });
  });

  it('a speed the user picks that is already the target is still their choice', () => {
    // A menu that writes 1× and then the pick in one go: both events read the pick.
    const step = onRateChange(appliedAt2(), snap({ playbackRate: DEFAULT }), 1005, 1000, DEFAULT);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(DEFAULT);
    const second = onRateChange(step.state, snap({ playbackRate: DEFAULT }), 1006, 1000, DEFAULT);
    expect(second.action).toEqual({ kind: 'none' });
    expect(second.state.override).toBe(DEFAULT);
  });

  it('a new default that lands between a release and its event settles the hold', () => {
    const held = onRateChange(appliedAt2(), snap({ playbackRate: 0 }), 4000, null, DEFAULT).state;
    // The site has let go to the old default; its event is still on its way.
    const moved = onDefaultChange(held, snap({ playbackRate: DEFAULT }), DEFAULT, 3);
    expect(moved.action).toEqual({ kind: 'set-rate', rate: 3 });
    expect(moved.state.hold).toBeNull();
    // That event reads our 3× and is taken for our echo; ours, after it, is the late one.
    let state = onRateChange(moved.state, snap({ playbackRate: 3 }), 4501, null, 3).state;
    state = onRateChange(state, snap({ playbackRate: 3 }), 4502, null, 3).state;
    // The video isn't held any more: the next pick is the user's choice, not a release.
    const step = onRateChange(state, snap({ playbackRate: 1.5 }), 9050, 9000, 3);
    expect(step.action).toEqual({ kind: 'none' });
    expect(step.state.override).toBe(1.5);
  });
});

describe('onControl (rule 5: our controls)', () => {
  it('moves the video and makes the new speed its override', () => {
    const step = onControl(appliedAt2(), snap({ playbackRate: DEFAULT }), 'speed-up', DEFAULT)!;
    expect(step.speed).toBe(2.25);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 2.25 });
    expect(step.state).toMatchObject({ override: 2.25, expected: [2.25] });
  });

  it('its own echo is ours, and a later site reset goes back to the new speed', () => {
    const step = onControl(appliedAt2(), snap({ playbackRate: DEFAULT }), 'slow-down', DEFAULT)!;
    const echo = onRateChange(step.state, snap({ playbackRate: 1.75 }), 1000, null, DEFAULT);
    expect(echo.state).toMatchObject({ override: 1.75, expected: [] });
    const reset = onRateChange(echo.state, snap({ playbackRate: 1 }), 2000, null, DEFAULT);
    expect(reset.action).toEqual({ kind: 'set-rate', rate: 1.75 });
  });

  it('steps from the video’s own speed, including the user’s earlier choice', () => {
    const overridden = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 1000, 900, DEFAULT).state;
    expect(onControl(overridden, snap({ playbackRate: 1.5 }), 'speed-up', DEFAULT)!.speed).toBe(1.75);
  });

  it('toggle-speed goes to 1× and back to the default', () => {
    const toOne = onControl(appliedAt2(), snap({ playbackRate: DEFAULT }), 'toggle-speed', DEFAULT)!;
    expect(toOne.action).toEqual({ kind: 'set-rate', rate: 1 });
    const back = onControl(toOne.state, snap({ playbackRate: 1 }), 'toggle-speed', DEFAULT)!;
    expect(back.action).toEqual({ kind: 'set-rate', rate: DEFAULT });
    expect(back.state.override).toBe(DEFAULT);
  });

  it('at the end of the range: no change to make, but the speed still becomes the override', () => {
    const atMax = onControl(appliedAt2(), snap({ playbackRate: 4 }), 'speed-up', DEFAULT)!;
    expect(atMax.action).toEqual({ kind: 'none' });
    expect(atMax.state.override).toBe(4);
  });

  it('takes back a source the site wore us down on', () => {
    const yielded: VideoState = { ...appliedAt2(), status: 'yielded', resets: [1, 2, 3, 4, 5, 6] };
    const step = onControl(yielded, snap({ playbackRate: 1 }), 'speed-up', DEFAULT)!;
    expect(step.action).toEqual({ kind: 'set-rate', rate: 1.25 });
    expect(step.state).toMatchObject({ status: 'applied', resets: [], override: 1.25 });
  });

  it('leaves alone videos with no metadata yet, live videos and unseen sources', () => {
    expect(onControl(undefined, snap(), 'speed-up', DEFAULT)).toBeNull();
    for (const status of ['waiting', 'live'] as const) {
      const state: VideoState = { ...appliedAt2(), status };
      expect(onControl(state, snap({ playbackRate: DEFAULT }), 'speed-up', DEFAULT)).toBeNull();
    }
    const otherSource = snap({ source: '2|https://example.com/b.webm', playbackRate: DEFAULT });
    expect(onControl(appliedAt2(), otherSource, 'speed-up', DEFAULT)).toBeNull();
  });
});

describe('rule 6: settings changed live', () => {
  it('a new default moves a video with no override', () => {
    const step = onDefaultChange(appliedAt2(), snap({ playbackRate: DEFAULT }), DEFAULT, 3);
    expect(step.action).toEqual({ kind: 'set-rate', rate: 3 });
    expect(step.state.expected).toEqual([3]);
  });

  it('two quick default changes: both echoes are ours, even right after the user’s input', () => {
    // 2 → 2.25 → 2.5 before either ratechange arrives. Both events read 2.5.
    const first = onDefaultChange(appliedAt2(), snap({ playbackRate: DEFAULT }), DEFAULT, 2.25);
    const second = onDefaultChange(first.state, snap({ playbackRate: 2.25 }), 2.25, 2.5);
    expect(second.action).toEqual({ kind: 'set-rate', rate: 2.5 });
    expect(second.state.expected).toEqual([2.25, 2.5]);

    // The user clicked in the page 100 ms ago, so an outside change would count as theirs.
    const echo1 = onRateChange(second.state, snap({ playbackRate: 2.5 }), 1000, 900, 2.5);
    const echo2 = onRateChange(echo1.state, snap({ playbackRate: 2.5 }), 1001, 900, 2.5);
    expect(echo2.state).toMatchObject({ expected: [], override: null });
    expect([echo1.action, echo2.action]).toEqual([{ kind: 'none' }, { kind: 'none' }]);

    // So the next default still moves it.
    expect(onDefaultChange(echo2.state, snap({ playbackRate: 2.5 }), 2.5, 3).action).toEqual({ kind: 'set-rate', rate: 3 });
  });

  it('a new default moves a video whose echo of our last change hasn’t arrived yet', () => {
    const applied = onMedia(undefined, snap(), 0, DEFAULT).state;
    expect(onDefaultChange(applied, snap({ playbackRate: DEFAULT }), DEFAULT, 3).action).toEqual({
      kind: 'set-rate',
      rate: 3,
    });
  });

  it('a new default leaves the user’s override alone', () => {
    const overridden = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 1000, 900, DEFAULT).state;
    expect(onDefaultChange(overridden, snap({ playbackRate: 1.5 }), DEFAULT, 3).action).toEqual({ kind: 'none' });
  });

  it('a new default leaves a video whose ratechange is still on its way to rules 3–4', () => {
    // The user picked 1.5× a moment ago; its ratechange hasn't been handled yet.
    const pending = onDefaultChange(appliedAt2(), snap({ playbackRate: 1.5 }), DEFAULT, 3);
    expect(pending.action).toEqual({ kind: 'none' });
    // When it arrives, rule 3 makes it the override, and rule 4 would undo a site reset to the new default.
    expect(onRateChange(pending.state, snap({ playbackRate: 1.5 }), 1000, 990, 3).state.override).toBe(1.5);
    expect(onRateChange(pending.state, snap({ playbackRate: 1 }), 1000, null, 3).action).toEqual({
      kind: 'set-rate',
      rate: 3,
    });
  });

  it('a new default leaves videos the rules aren’t applying to alone', () => {
    for (const status of ['waiting', 'live', 'yielded'] as const) {
      const state: VideoState = { ...appliedAt2(), status };
      expect(onDefaultChange(state, snap({ playbackRate: DEFAULT }), DEFAULT, 3).action).toEqual({ kind: 'none' });
    }
    const otherSource = onDefaultChange(appliedAt2(), snap({ source: '2|https://example.com/b.webm' }), DEFAULT, 3);
    expect(otherSource.action).toEqual({ kind: 'none' });
  });

  it('turning the site off puts back the speed the video had before', () => {
    expect(onDisable(appliedAt2(), snap({ playbackRate: DEFAULT }))).toEqual({ kind: 'set-rate', rate: 1 });
    const fromHalf = onMedia(undefined, snap({ playbackRate: 0.5 }), 0, DEFAULT).state;
    expect(onDisable(fromHalf, snap({ playbackRate: DEFAULT }))).toEqual({ kind: 'set-rate', rate: 0.5 });
  });

  it('turning the site off restores the earlier speed over the user’s override too', () => {
    const overridden = onRateChange(appliedAt2(), snap({ playbackRate: 1.5 }), 1000, 900, DEFAULT).state;
    expect(onDisable(overridden, snap({ playbackRate: 1.5 }))).toEqual({ kind: 'set-rate', rate: 1 });
  });

  it('turning the site off leaves alone what the rules weren’t applying to', () => {
    for (const status of ['waiting', 'live', 'yielded'] as const) {
      const state: VideoState = { ...appliedAt2(), status };
      expect(onDisable(state, snap({ playbackRate: 1.5 }))).toEqual({ kind: 'none' });
    }
    expect(onDisable(appliedAt2(), snap({ playbackRate: 1 }))).toEqual({ kind: 'none' });
  });
});
