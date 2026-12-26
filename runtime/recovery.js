(function (K) {
    "use strict";
    // Keeps add-ons from locking anyone out of Discord. Every start counts up, and a start that lasts resets the count, so
    // two short ones in a row mean something is wrong: the next start leaves plugins and the theme off. The plugin being
    // started is noted too, so one that ends the app on the spot is known by name.
    const COUNT = "korg.recovery:starts";
    const STARTING = "korg.recovery:starting";
    const SETTLED = 10000;
    const bridge = globalThis.__KORG_NATIVE__;
    const store = bridge && typeof bridge.storage === "function" ? bridge.storage : () => null;
    const attempt = callback => { try { return callback(); } catch { return null; } };
    const starts = Number(attempt(() => store("get", COUNT))) || 0;
    const culprit = attempt(() => store("get", STARTING)) || null;
    const recovery = { active: starts >= 2, culprit };
    if (culprit) attempt(() => store("remove", STARTING, ""));
    recovery.starting = id => attempt(() => id ? store("set", STARTING, id) : store("remove", STARTING, ""));
    // Called when Discord starts its interface. iOS also launches the app in the background, which must not count.
    let waiting = false;
    recovery.appStarted = () => {
        if (waiting || typeof setTimeout !== "function") return;
        waiting = true;
        attempt(() => store("set", COUNT, String(recovery.active ? 0 : starts + 1)));
        setTimeout(() => attempt(() => store("remove", COUNT, "")), SETTLED);
    };
    K.recovery = recovery;
})(globalThis.__KORG_INTERNAL__);
