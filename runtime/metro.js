(function (K) {
    "use strict";
    const records = new Set();
    const listeners = new Set();
    const notifying = new Set();
    // Each exports object is announced once. Replaying every module on every lookup made one
    // findByProps cost O(modules^2) once a listener did its own lookups, as the UI listener does.
    const notified = new Set();
    const wrappers = new WeakMap();
    const factories = new WeakMap();
    const hooks = new Map();
    // Which Metro functions have been called at least once; the first call of each is reported to the native loader.
    const seen = new Set();
    let lastError;
    let scanning = false;
    let announced = 0;
    // Modules the UI identified for certain (the real React, the real react-native). Lookups by shape can match a
    // different module that happens to export the same names, so the identified ones win.
    const preferred = {};
    const looksLikeExports = value => value !== null && (typeof value === "object" || typeof value === "function");
    // React Native's native modules are engine host objects. One answers "yes" for every property name, also through
    // the prototype chain, so a lookup by property names would take it for React, react-native, or anything else.
    const ABSENT = "__korg_absent__";
    function claimsEverything(value) {
        try { return ABSENT in Object(value); } catch { return true; }
    }

    function record(value) {
        if (!looksLikeExports(value)) return value;
        records.add(value);
        try {
            const descriptors = Object.getOwnPropertyDescriptors(value);
            for (const key of Reflect.ownKeys(descriptors)) {
                const descriptor = descriptors[key];
                if (descriptor && Object.prototype.hasOwnProperty.call(descriptor, "value") && looksLikeExports(descriptor.value)) records.add(descriptor.value);
            }
        } catch (error) { lastError = error; }
        return value;
    }
    function notify(value, completed = false) {
        // A finished factory is announced even if a scan already saw its partial exports; that happens once per module.
        if (!looksLikeExports(value) || notifying.has(value) || (!completed && notified.has(value))) return;
        notified.add(value);
        notifying.add(value);
        // Keep the diagnostics screen current without reporting on every module.
        if (++announced % 100 === 0 && K.reportStatus) { try { K.reportStatus(); } catch (error) { lastError = error; } }
        try {
            for (const listener of Array.from(listeners)) {
                try { listener(value); } catch (error) { lastError = error; }
            }
        } finally { notifying.delete(value); }
    }
    function captureModule(module) {
        try {
            if (!module || module.isInitialized === false) return;
            let publicExports;
            let exports;
            try { publicExports = module.publicModule && module.publicModule.exports; } catch (error) { lastError = error; }
            try { exports = module.exports; } catch (error) { lastError = error; }
            record(publicExports);
            record(exports);
            notify(exports || publicExports);
        } catch (error) { lastError = error; }
    }
    // Every module Metro was told about, by id. Most are never loaded in a session, but plugins look for them anyway.
    const table = new Map();
    const paths = new Map();
    const importing = [];
    let fingerprint = 0;
    let loadingForPlugin = 0;
    function wrapFactory(factory, id) {
        if (factories.has(factory)) return factories.get(factory);
        const entry = { id, done: false, bad: false, exports: undefined };
        if (id !== undefined) table.set(id, entry);
        const wrapped = function (...args) {
            importing.push(id);
            let result;
            try { result = factory.apply(this, args); } finally { importing.pop(); }
            entry.done = true;
            entry.exports = args[4] ? args[4].exports : args[5];
            watchPaths(entry.exports);
            try {
                const module = args[4];
                let exports = args[5];
                try { if (module) exports = module.exports; } catch (error) { lastError = error; }
                // Loading thousands of modules for one lookup must not grow the list older lookups walk through.
                if (!loadingForPlugin) record(exports);
                notify(exports, true);
            } catch (error) { lastError = error; }
            return result;
        };
        factories.set(factory, wrapped);
        factories.set(wrapped, wrapped);
        return wrapped;
    }
    // Discord's modules announce their source path when they finish loading. That is the only name some of them have.
    function watchPaths(exports) {
        try {
            const descriptor = looksLikeExports(exports) && Object.getOwnPropertyDescriptor(exports, "fileFinishedImporting");
            if (!descriptor || typeof descriptor.value !== "function" || descriptor.value.__korg) return;
            const original = descriptor.value;
            const watched = function (path) {
                if (importing.length && typeof path === "string") paths.set(path, importing[importing.length - 1]);
                return original.apply(this, arguments);
            };
            watched.__korg = true;
            exports.fileFinishedImporting = watched;
        } catch (error) { lastError = error; }
    }
    // Loads one module, or returns undefined if it cannot be loaded. Never throws and never reaches the host's fatal handler.
    function load(id) {
        const entry = table.get(id);
        if (!entry || entry.bad) return undefined;
        if (entry.done) return entry.exports;
        const require = globalThis.__r;
        if (typeof require !== "function") return undefined;
        K.quiet = (K.quiet || 0) + 1;
        loadingForPlugin += 1;
        K.quietError = undefined;
        try { require(id); } catch (error) { K.quietError = error; }
        finally { K.quiet -= 1; loadingForPlugin -= 1; }
        if (!entry.done) entry.bad = true;
        return entry.exports;
    }
    function wrap(value, name) {
        if (typeof value !== "function") return value;
        let byName = wrappers.get(value);
        if (!byName) wrappers.set(value, byName = new Map());
        if (byName.has(name)) return byName.get(name);
        const wrapped = function (...args) {
            hookGlobal("__d");
            hookGlobal("__r");
            const first = !seen.has(name);
            seen.add(name);
            if (name === "__d" && typeof args[0] === "function") {
                args[0] = wrapFactory(args[0], args[1]);
                // Identifies this exact bundle: a Discord update changes ids or dependencies.
                fingerprint = (Math.imul(fingerprint, 31) + Number(args[1]) + (args[2] && args[2].length || 0)) | 0;
            }
            const result = value.apply(this, args);
            if (name === "__r") {
                record(result);
                notify(result);
            }
            if (first && K.reportStatus) K.reportStatus(true);
            return result;
        };
        byName.set(name, wrapped);
        try {
            for (const key of Reflect.ownKeys(value)) {
                if (["name", "length", "prototype", "caller", "arguments"].includes(key)) continue;
                try {
                    const descriptor = Object.getOwnPropertyDescriptor(value, key);
                    if (key === "getModules" && descriptor && typeof descriptor.value === "function") descriptor.value = descriptor.value.bind(value);
                    Object.defineProperty(wrapped, key, descriptor);
                } catch (error) { lastError = error; }
            }
        } catch (error) { lastError = error; }
        return wrapped;
    }
    function hookGlobal(name) {
        try {
            const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
            if (descriptor && hooks.has(name) && descriptor.get === hooks.get(name)) return true;
            if (descriptor && descriptor.configurable === false) return false;
            let current = descriptor && "value" in descriptor ? descriptor.value : undefined;
            const getter = function () {
                const value = descriptor && descriptor.get ? descriptor.get.call(this) : current;
                return wrap(value, name);
            };
            Object.defineProperty(globalThis, name, {
                configurable: true,
                enumerable: descriptor ? descriptor.enumerable : true,
                get: getter,
                set(value) {
                    if (descriptor && descriptor.set) {
                        try { descriptor.set.call(this, value); } catch (error) { lastError = error; }
                    } else current = value;
                },
            });
            hooks.set(name, getter);
            return true;
        } catch (error) {
            lastError = error;
            return false;
        }
    }
    function scan() {
        if (scanning) return;
        scanning = true;
        try {
            const require = globalThis.__r;
            if (require && typeof require.getModules === "function") {
                const modules = require.getModules();
                const values = modules && typeof modules.values === "function" ? modules.values() : Object.values(modules || {});
                for (const module of values) captureModule(module);
            }
        } catch (error) { lastError = error; }
        finally { scanning = false; }
    }
    function install() {
        // Metro may replace configurable accessors with defineProperty during startup.
        hookGlobal("__d");
        hookGlobal("__r");
        scan();
    }
    function getAll() {
        install();
        return Array.from(records);
    }
    function subscribe(listener) {
        if (typeof listener !== "function") throw new TypeError("metro.subscribe requires a listener");
        // A new listener hears about modules captured before it subscribed; older listeners do not hear them again.
        const earlier = Array.from(notified);
        listeners.add(listener);
        scan();
        for (const value of earlier) {
            if (!listeners.has(listener)) break;
            try { listener(value); } catch (error) { lastError = error; }
        }
        return () => listeners.delete(listener);
    }
    function find(filter) {
        if (typeof filter !== "function") throw new TypeError("metro.find requires a predicate");
        return getAll().find(value => {
            try { return filter(value); } catch { return false; }
        });
    }
    function findByProps(...properties) {
        const props = properties.length === 1 && Array.isArray(properties[0]) ? properties[0] : properties;
        return find(value => !claimsEverything(value) && props.every(key => key in Object(value)));
    }
    function findByName(name, defaultExport = true) {
        for (const value of getAll()) {
            const candidates = [];
            if (defaultExport && looksLikeExports(value)) {
                try {
                    const descriptor = Object.getOwnPropertyDescriptor(value, "default");
                    if (descriptor && Object.prototype.hasOwnProperty.call(descriptor, "value")) candidates.push(descriptor.value);
                } catch { /* An inaccessible export is not a match. */ }
            }
            candidates.push(value);
            const match = candidates.find(candidate => typeof candidate === "function" && (candidate.displayName === name || candidate.name === name));
            if (match) return match;
        }
        return undefined;
    }
    function findByStoreName(name) {
        return find(value => {
            if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
            try { return typeof value.getName === "function" && value.getName() === name; } catch { return false; }
        });
    }
    const common = {};
    // Hermes shares one binding across loop iterations, so each getter is made by a function call.
    function defineCommon(name) {
        const candidates = name === "React" ? ["createElement", "useState"] : name === "ReactNative" ? ["View", "Text"] : ["dispatch", "subscribe"];
        Object.defineProperty(common, name, {
            enumerable: true,
            get() {
                const found = preferred[name] || findByProps(...candidates);
                if (!found) throw new Error(`Korg Metro module unavailable: ${name}`);
                return found;
            },
        });
    }
    ["React", "ReactNative", "FluxDispatcher"].forEach(name => defineCommon(name));
    function status() {
        const active = {};
        for (const name of ["__d", "__r"]) {
            const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
            active[name] = Boolean(descriptor && hooks.has(name) && descriptor.get === hooks.get(name));
        }
        return { moduleCount: records.size, hooks: active, error: lastError ? String(lastError.message || lastError) : null };
    }
    function bucket(count) { return count < 100 ? String(count) : `${Math.floor(count / 100) * 100}+`; }
    // The lines the diagnostics screen shows under "runtime status". Counts are rounded so the text only changes when
    // something meaningful does (the native bridge sends a status only when its text differs from the last one).
    function statusText(snapshot) {
        const metro = snapshot.metro;
        const lines = [`Metro: hooks __d=${metro.hooks.__d ? "yes" : "no"} __r=${metro.hooks.__r ? "yes" : "no"}, modules seen ${bucket(metro.moduleCount)}${metro.error ? `, Metro error: ${metro.error}` : ""}`];
        if (K.ui && typeof K.ui.describe === "function") { try { lines.push(...K.ui.describe()); } catch (error) { lines.push(`UI status unavailable: ${String(error && error.message || error)}`); } }
        else lines.push("UI: not loaded");
        if (K.looks) lines.push(K.looks.describe());
        lines.push(`Storage: ${snapshot.storage}`);
        lines.push(`Errors recorded by Korg: ${snapshot.errors}`);
        return lines.join("\n");
    }
    K.reportStatus = function (force) {
        let storage = "unknown";
        try { storage = K.storage ? (K.storage.source || K.storage.status) : "not loaded"; } catch (error) { storage = `error: ${String(error && error.message || error)}`; }
        const snapshot = { metro: status(), ui: K.ui && K.ui.status ? K.ui.status() : { phase: "waiting" }, errors: K.errors ? K.errors.length : 0, storage };
        globalThis.__KORG_DIAGNOSTICS__ = snapshot;
        if (K.native && typeof K.native.status === "function") K.native.status(statusText(snapshot), force === true);
        return snapshot;
    };
    function prefer(name, value) { if (value) preferred[name] = value; }
    K.metro = { status, install, refresh: getAll, getAll, claimsEverything, table, paths, load, bundleId: () => `${table.size}.${fingerprint >>> 0}`, find, findByProps, findByName, findByStoreName, common, subscribe, prefer, get lastError() { return lastError; } };
    install();
    K.reportStatus(true);
})(globalThis.__KORG_INTERNAL__);