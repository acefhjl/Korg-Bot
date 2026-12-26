(function (K) {
    "use strict";
    // A console on the phone: shows what Discord and plugins log, and runs JavaScript with the plugin API at hand.
    const LIMIT = 200;
    const entries = [];
    const listeners = new Set();
    let sequence = 0;
    let recording = false;
    let api = null;
    let announced = false;

    // Text for any value. Never throws, never runs a getter, and stops at a sensible depth and length.
    function inspect(value, depth = 2, seen = []) {
        try {
            if (typeof value === "string") return seen.length ? JSON.stringify(value.length > 200 ? `${value.slice(0, 200)}…` : value) : value;
            if (typeof value === "bigint") return `${value}n`;
            if (typeof value === "function") return `[function ${value.name || "unnamed"}]`;
            if (value === null || typeof value !== "object") return String(value);
            const field = name => { const property = Object.getOwnPropertyDescriptor(value, name); return property && property.value; };
            if (value instanceof Error || typeof field("stack") === "string" && typeof field("message") === "string") return String(value.stack || value.message).slice(0, 1500);
            if (seen.includes(value)) return "[seen above]";
            if (K.metro.claimsEverything(value)) return "[native object]";
            const names = Object.getOwnPropertyNames(value).filter(name => !Array.isArray(value) || name !== "length");
            if (depth < 0) return Array.isArray(value) ? `[${value.length} items]` : `{${names.length} keys}`;
            const next = seen.concat([value]);
            const shown = names.slice(0, 40).map(name => {
                const property = Object.getOwnPropertyDescriptor(value, name);
                const text = property && "value" in property ? inspect(property.value, depth - 1, next) : "[getter]";
                return Array.isArray(value) ? text : `${name}: ${text}`;
            });
            if (names.length > shown.length) shown.push(`… ${names.length - shown.length} more`);
            return Array.isArray(value) ? `[${shown.join(", ")}]` : `{ ${shown.join(", ")} }`;
        } catch (error) { return `[can't show: ${String(error && error.message || error)}]`; }
    }
    function add(level, values) {
        entries.push({ id: ++sequence, level, text: Array.from(values, value => inspect(value)).join(" ").slice(0, 4000) });
        if (entries.length > LIMIT) entries.shift();
        // Logging can happen while a screen is being drawn, and in bursts, so listeners hear about it once, afterwards.
        if (announced) return;
        announced = true;
        Promise.resolve().then(() => { announced = false; for (const listener of listeners) { try { listener(); } catch { /* A console must not log its own failures. */ } } });
    }
    function record() {
        if (recording || !globalThis.console) return;
        recording = true;
        const watch = level => {
            const original = globalThis.console[level];
            if (typeof original !== "function") return;
            globalThis.console[level] = function (...values) { add(level, values); return original.apply(this, values); };
        };
        ["log", "info", "warn", "error"].forEach(watch);
        for (const error of K.errors || []) add("error", [error.text || error.message || error]);
    }
    async function run(code) {
        K.vendetta.shareReact();
        if (!api) api = K.vendetta.createForPlugin({ id: "korg-console", name: "Console" }, K.createCompatibility("korg-console")).api;
        add("input", [code]);
        try {
            let compiled;
            try { compiled = new Function("vendetta", "bunny", `return (${code}\n);`); }
            catch (error) { if (!(error instanceof SyntaxError)) throw error; compiled = new Function("vendetta", "bunny", code); }
            const result = await compiled(api, api);
            add("result", [result]);
            return result;
        } catch (error) { add("error", [error]); return undefined; }
    }
    K.devtools = { entries, inspect, record, run, clear() { entries.length = 0; }, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
})(globalThis.__KORG_INTERNAL__);
