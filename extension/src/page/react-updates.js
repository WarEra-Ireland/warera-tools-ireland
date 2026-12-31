/*
 *  REACT'S UPDATES OF THE GAME'S PAGE
 *  React tells a hook on the page after each update it made, in the game's
 *  released build too: the one React DevTools listens to. The call comes
 *  once the page has changed and before the browser draws it. This module,
 *  in the page's own world, puts that hook there before the game's scripts
 *  start, or goes along with the one that is there, and tells `changed`.
 *
 *    ReactUpdates.listen(window, changed) -> { report, roots, stop }
 *      changed()  called within each update. What it throws goes nowhere.
 *      report()   for the diagnostics, in plain data (its own comment).
 *      roots()    the roots React has drawn: root.current is the tree of
 *                 components on the page now.
 *      stop()     takes this one's part out again.
 *
 *  It only listens. Another's hook (React DevTools, another extension) keeps
 *  every call it had, with the same arguments and `this`. React takes the
 *  hook once, as it starts, but looks up the function on it at each update:
 *  so an extension updated in an open page goes on with the hook the one
 *  before it left. With none there when React started, nothing is ever
 *  heard, and the report says so.
 */
const ReactUpdates = (() => {
  const HOOK = '__REACT_DEVTOOLS_GLOBAL_HOOK__';
  // Updates are counted over a second for the most at once, and over the last ten for how many there are now.
  const SECOND = 1000, LATELY = 10000;

  // A hook that does nothing, with what React and those who look for a hook expect of one.
  function quiet() {
    const renderers = new Map();
    return {
      supportsFiber: true, renderers, checkDCE() {},
      inject(renderer) { renderers.set(renderers.size + 1, renderer); return renderers.size; },
      onCommitFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    };
  }

  function listen(page, changed) {
    const clock = () => page.performance.now(), began = clock();
    const roots = new Set(), joined = [];
    let own = null, stopped = false, telling = false, failed = null;
    // How many there were, the times of the last ten seconds', and what our part of them took, in ms.
    let updates = 0, times = [], most = 0, spent = 0, longest = 0;

    function heard(root) {
      if (stopped || telling) return;
      telling = true;
      const at = clock();
      try {
        updates++;
        times.push(at);
        while (times[0] <= at - LATELY) times.shift();
        let lately = 0;
        for (let i = times.length - 1; i >= 0 && times[i] > at - SECOND; i--) lately++;
        most = Math.max(most, lately);
        // A root whose tree is gone was taken off the page.
        if (root?.current?.child) roots.add(root); else roots.delete(root);
        changed();
      } catch (error) {
        failed = String(error?.message || error).slice(0, 200);
      }
      const took = clock() - at;
      spent += took;
      longest = Math.max(longest, took);
      telling = false;
    }

    // Goes along with the hook the page has now, unless that is done already.
    function join() {
      try {
        const hook = page[HOOK];
        if (stopped || !hook || joined.some(j => j.hook === hook)) return;
        const theirs = hook.onCommitFiberRoot;
        const ours = function (...args) {
          try { return typeof theirs === 'function' ? theirs.apply(this, args) : undefined; } finally { heard(args[1]); }
        };
        hook.onCommitFiberRoot = ours;
        if (hook.onCommitFiberRoot === ours) joined.push({ hook, theirs, ours });
      } catch (error) {
        failed = String(error?.message || error).slice(0, 200);
      }
    }

    try {
      if (!page[HOOK]) {
        // On what the window inherits from, not on the window: React finds it there as well, while React DevTools, when it
        // starts after this, still sees a window without a hook and puts its own there, which React then takes.
        own = quiet();
        Object.defineProperty(Object.getPrototypeOf(page), HOOK, { value: own, configurable: true, writable: true, enumerable: false });
      }
    } catch (error) {
      failed = String(error?.message || error).slice(0, 200);
    }
    join();
    // Such a later one is there by the time the page is read, before the game's scripts run.
    page.document.addEventListener('readystatechange', join, { once: true });

    return {
      roots: () => [...roots],
      stop() {
        stopped = true;
        page.document.removeEventListener('readystatechange', join);
        for (const { hook, theirs, ours } of joined) if (hook.onCommitFiberRoot === ours) hook.onCommitFiberRoot = theirs;
      },
      /**
       * { hook ('ours', 'another's', or null: none could be put there),
       *   taken (whether React took one of them as it started, as far as the hook says),
       *   updates, seconds (since the start), lately (updates in the last
       *   ten seconds), most (in any one second), spent and longest (our
       *   part of all of them, and of one, in ms), components (on the page),
       *   walk (going through them all, in ms), failed (the last error of
       *   ours, or null) }.
       */
      report() {
        const at = clock();
        let components = 0;
        for (const root of roots) {
          const waiting = [root.current];
          while (waiting.length) {
            const fiber = waiting.pop();
            components++;
            if (fiber.sibling) waiting.push(fiber.sibling);
            if (fiber.child) waiting.push(fiber.child);
          }
        }
        return {
          hook: !joined.length ? null : joined.some(j => j.hook !== own) ? 'another\'s' : 'ours',
          taken: joined.some(j => j.hook.renderers?.size > 0),
          updates, seconds: (at - began) / 1000, lately: times.filter(t => t > at - LATELY).length, most, spent, longest,
          components, walk: clock() - at, failed,
        };
      },
    };
  }

  return { listen };
})();
if (typeof module !== 'undefined') module.exports = ReactUpdates;
