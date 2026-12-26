import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../runtime/plugins.js", import.meta.url), "utf8");
const runtimeSources = Object.fromEntries(await Promise.all(["core", "metro", "patcher", "storage", "compat", "themes", "plugins", "ui", "start"].map(async name => [name, await readFile(new URL(`../runtime/${name}.js`, import.meta.url), "utf8")])));
const CACHE_KEY = "korg.runtime.plugins.v1:registry";
const response = (text, url = "https://example.test/plugin.js", status = 200) => ({
    ok: status >= 200 && status < 300, status, url,
    headers: { get: () => String(new TextEncoder().encode(text).length) }, text: async () => text,
});
const bundle = "module.exports = { onLoad() {}, onUnload() {} };";
function fixture(fetcher = async url => response(bundle, url), options = {}) {
    const disk = options.disk || new Map();
    const logs = [];
    const scopes = [];
    const objects = new Map();
    const context = vm.createContext({ URL: options.URL || URL, fetch: fetcher, AbortController, TextEncoder: options.noEncoder ? undefined : TextEncoder,
        setTimeout, clearTimeout, __KORG_INTERNAL__: null });
    const control = { available: true, readError: null, saveError: null, flushError: null };
    const createScope = id => ({
        AsyncStorage: {
            async getItem(key) {
                if (!control.available) throw Error("storage unavailable");
                if (control.readError) throw control.readError;
                return disk.get(`${id}:${key}`) ?? null;
            },
            async setItem(key, value) {
                if (!control.available) throw Error("storage unavailable");
                if (control.saveError) throw control.saveError;
                disk.set(`${id}:${key}`, value);
            },
        },
    async createStorage(key, settings) {
        const fullKey = `${id}:${key}`;
        if (!objects.has(fullKey)) objects.set(fullKey, structuredClone(settings?.defaults || {}));
        return objects.get(fullKey);
    },
        async flush() { if (control.flushError) throw control.flushError; },
    });
    const React = { count: 0, useState() { return [0, () => { React.count++; }]; }, useEffect(callback) { callback(); } };
    const K = {
        log: Object.fromEntries(["info", "warn", "error"].map(level => [level, (...values) => logs.push([level, ...values])])),
        metro: { common: { React } },
        storage: { createScope, createStorage: async (key, options) => createScope("core").createStorage(key, options), get status() { return control.available ? "persistent" : "unavailable"; } },
        createCompatibility(id) {
            const scope = { id, metro: { common: { React } }, patcher: {}, storage: createScope(id), ui: {}, plugin: {},
                unpatchAll() { this.cleaned = true; } };
            scopes.push(scope);
            return scope;
        },
    };
    context.__KORG_INTERNAL__ = K;
    vm.runInContext(source, context);
    return { plugins: K.plugins, K, context, disk, logs, scopes, control, React };
}
const saved = fixture => JSON.parse(fixture.disk.get(CACHE_KEY));

test("installs bundle disabled and passes awaited, isolated plugin storage and manifest", async () => {
    const f = fixture(async url => response("module.exports = { onLoad() { const p = require('@vendetta/plugin'); p.storage.loads = (p.storage.loads || 0) + 1; if (p.storage.then) throw Error('not awaited'); }, Settings() {} };", url));
    const item = await f.plugins.install("https://example.test/a.js", { kind: "bundle", options: { mode: "demo" } });
    assert.equal(item.enabled, false);
    assert.equal(saved(f).plugins.length, 1);
    await f.plugins.setEnabled(item.id, true);
    assert.equal(f.plugins.isActive(item.id), true);
    assert.equal(f.scopes[0].plugin.storage.loads, 1);
    assert.equal(f.scopes[0].plugin.manifest.name, "a.js");
    assert.equal(f.scopes[0].plugin.options.mode, "demo");
    assert.equal(typeof f.plugins.getSettings(item.id), "function");
    await f.plugins.setEnabled(item.id, false);
    await f.plugins.setEnabled(item.id, true);
    assert.equal(f.scopes.at(-1).plugin.storage.loads, 2);
    const other = await f.plugins.install("https://example.test/b.js", "bundle");
    await f.plugins.setEnabled(other.id, true);
    assert.equal(f.scopes.at(-1).plugin.storage.loads, 1);
});

test("a link that turns out to hold a manifest installs the plugin it names", async () => {
    const f = fixture(async url => response(url.endsWith("/plugin") ? '{"name":"Demo","main":"main.js"}' : bundle, url));
    const item = await f.plugins.install("https://example.test/dir/plugin", "bundle");
    assert.equal(item.name, "Demo");
    await f.plugins.setEnabled(item.id, true);
    assert.equal(f.plugins.isActive(item.id), true);
    await f.plugins.update(item.id);
    assert.equal(saved(f).plugins[0].url, "https://example.test/dir/main.js");
});

test("manifest resolves relative bundle and redirects remain HTTPS", async () => {
    const requests = [];
    const f = fixture(async url => {
        requests.push(url);
        if (url.endsWith("plugin.json")) return response('{"name":"Demo","description":"Example","main":"src/main.js","version":"1"}', "https://cdn.test/path/plugin.json");
        return response(bundle, "https://cdn.test/path/src/main.js");
    });
    const item = await f.plugins.install("https://example.test/plugin.json", "manifest");
    assert.equal(item.name, "Demo");
    assert.deepEqual(requests, ["https://example.test/plugin.json", "https://cdn.test/path/src/main.js"]);
    await f.plugins.setEnabled(item.id, true);
    assert.equal(f.scopes[0].plugin.manifest.version, "1");
    const unsafe = fixture(async url => response(bundle, "http://insecure.test/a.js"));
    await assert.rejects(unsafe.plugins.install("https://example.test/a.js", "bundle"), /Only HTTPS/);
});

test("runtime SyntaxError runs once; startup failures clean scope and restore state", async () => {
    for (const code of [
        "(() => { require('react').count++; throw new SyntaxError('runtime syntax'); })()",
        "module.exports = { onLoad() { require('react').count++; throw Error('broken'); } };",
    ]) {
        const f = fixture(async url => response(code, url));
        const item = await f.plugins.install("https://example.test/fail.js", "bundle");
        await assert.rejects(f.plugins.setEnabled(item.id, true), /runtime syntax|broken/);
        assert.equal(f.React.count, 1);
        assert.equal(f.plugins.isActive(item.id), false);
        assert.equal(saved(f).plugins[0].enabled, false);
        assert.equal(f.scopes[0].cleaned, true);
    }
});

test("partial dependency mappings expose compatibility namespaces", async () => {
    const f = fixture(async url => response("module.exports = { onLoad() { for (const root of ['vendetta', 'bunny']) { if (!require('@' + root + '/storage').createStorage) throw Error('storage'); if (!require('@' + root + '/plugin').storage) throw Error('plugin'); if (!require('@' + root + '/metro/common').React) throw Error('common'); } } };", url));
    const item = await f.plugins.install("https://example.test/api.js", "bundle");
    await f.plugins.setEnabled(item.id, true);
    assert.equal(f.plugins.isActive(item.id), true);
});

test("updates preserve enablement and old cache on download, save, or replacement failure", async () => {
    let body = bundle;
    const f = fixture(async url => response(body, url));
    const item = await f.plugins.install("https://example.test/update.js", "bundle");
    await f.plugins.setEnabled(item.id, true);
    const oldCache = f.disk.get(CACHE_KEY);
    body = "x".repeat(2 * 1024 * 1024 + 1);
    await assert.rejects(f.plugins.update(item.id), /2 MiB/);
    assert.equal(f.disk.get(CACHE_KEY), oldCache);
    assert.equal(f.plugins.isActive(item.id), true);
    body = "module.exports = { onLoad() {} };";
    f.control.saveError = Error("save refused");
    await assert.rejects(f.plugins.update(item.id), /save refused/);
    assert.equal(f.disk.get(CACHE_KEY), oldCache);
    f.control.saveError = null;
    body = "module.exports = { onLoad() { throw Error('replacement failed'); } };";
    await assert.rejects(f.plugins.update(item.id), /replacement failed/);
    assert.equal(saved(f).plugins[0].source, bundle);
    assert.equal(f.plugins.isActive(item.id), true);
    body = "module.exports = { onLoad() {} };";
    await f.plugins.update(item.id);
    assert.equal(f.plugins.list()[0].enabled, true);
    assert.equal(f.plugins.isActive(item.id), true);
    assert.equal(saved(f).plugins[0].source, body);
});

test("full URL identity avoids hash collisions and redirect aliases", async () => {
    const f = fixture(async () => response(bundle, "https://cdn.test/shared.js"));
    const a = await f.plugins.install("https://example.test/a.js?x=1&y=2", "bundle");
    const b = await f.plugins.install("https://example.test/a.js?x=1%26y=2", "bundle");
    assert.notEqual(a.id, b.id);
    assert.equal(a.id, `remote-${encodeURIComponent("https://example.test/a.js?x=1&y=2")}`);
    assert.equal(f.plugins.list().length, 2);
});

test("initialization shares its promise, preserves unreadable cache, and retries", async () => {
    const f = fixture();
    f.control.readError = Error("read failed");
    const first = f.plugins.initialize();
    assert.equal(f.plugins.initialize(), first);
    await assert.rejects(first, /read failed/);
    await assert.rejects(f.plugins.install("https://example.test/a.js", "bundle"), /read failed/);
    assert.match(f.plugins.status().error, /read failed/);
    f.control.readError = null;
    await f.plugins.retry();
    await f.plugins.install("https://example.test/a.js", "bundle");
    assert.equal(saved(f).plugins.length, 1);
    const raw = f.disk.get(CACHE_KEY);
    f.disk.set(CACHE_KEY, "bad JSON");
    const broken = fixture(undefined, { disk: f.disk });
    await assert.rejects(broken.plugins.initialize(), /JSON/);
    await assert.rejects(broken.plugins.install("https://example.test/b.js", "bundle"), /JSON/);
    assert.equal(broken.disk.get(CACHE_KEY), "bad JSON");
    f.disk.set(CACHE_KEY, raw);
});

test("reload restores enabled plugins without network and remove stops them", async () => {
    const first = fixture(async url => response(bundle, url));
    const item = await first.plugins.install("https://example.test/persist.js", "bundle");
    await first.plugins.setEnabled(item.id, true);
    const second = fixture(async () => { throw Error("network must not be needed"); }, { disk: first.disk });
    await Promise.all([second.plugins.initialize(), second.plugins.initialize()]);
    assert.equal(second.plugins.isActive(item.id), true);
    assert.equal(await second.plugins.remove(item.id), true);
    assert.equal(second.plugins.isActive(item.id), false);
    assert.equal(second.plugins.list().length, 0);
});

test("rejects non-HTTPS, unsafe manifest paths, dependencies, and oversized UTF-8 without TextEncoder", async () => {
    const f = fixture(async url => response('{"name":"x","main":"../outside.js"}', url));
    await assert.rejects(f.plugins.install("http://example.test/a.js", "bundle"), /HTTPS/);
    await assert.rejects(f.plugins.install("https://example.test/plugin.json", "manifest"), /relative bundle path/);
    const unsupported = fixture(async url => response("require('fs')", url));
    const item = await unsupported.plugins.install("https://example.test/a.js", "bundle");
    await assert.rejects(unsupported.plugins.setEnabled(item.id, true), /dependency is not available/);
    assert.equal(unsupported.scopes[0].cleaned, true);
    for (const text of ["é".repeat(1048577), "😀".repeat(524289), "\uD800".repeat(699051)]) {
        const large = fixture(async url => response(text, url), { noEncoder: true });
        await assert.rejects(large.plugins.install("https://example.test/a.js", "bundle"), /2 MiB/);
    }
});


test("themes use scoped storage, notify subscribers, and roll back failed persistence", async () => {
    const f = fixture();
    const values = new Map();
    f.K.storage = { createScope: () => ({
        AsyncStorage: {
            async getItem(key) { return values.get(key) ?? null; },
            async setItem(key, value) { if (f.control.saveError) throw f.control.saveError; values.set(key, value); },
        },
        async flush() {},
    }) };
    vm.runInContext(runtimeSources.themes, f.context);
    const changes = [];
    f.K.themes.subscribe((_palette, name) => changes.push(name));
    await f.K.themes.initialize();
    await f.K.themes.select("paper");
    assert.equal(f.K.themes.colors().background, "#F2F2EE");
    assert.deepEqual(changes, ["discord", "paper"]);
    f.control.saveError = Error("write failed");
    await assert.rejects(f.K.themes.select("ember"), /write failed/);
    assert.equal(f.K.themes.current(), "paper");
});

test("startup attaches synchronously before blocked theme/plugin persistence", () => {
    const K = { log: { info() {}, warn() {}, error() {} }, ui: { initialize() { this.called = true; return { attached: true }; } }, themes: { initialize() { throw Error("must not await theme first"); } } };
    const context = vm.createContext({ __KORG_INTERNAL__: K, Promise, Date });
    vm.runInContext(runtimeSources.start, context);
    assert.equal(K.ui.called, true);
    assert.equal(K.runtime.ready, false);
});

test("UI waits for the host modules, installs its wrapper once they appear, and rerenders from real themes", async () => {
    const f = fixture();
    const featureStore = new Map();
    f.K.storage = { createScope: () => ({
        AsyncStorage: { async getItem(key) { return featureStore.get(key) ?? null; }, async setItem(key, value) { featureStore.set(key, value); } },
        async flush() {},
    }) };
    vm.runInContext(runtimeSources.themes, f.context);
    vm.runInContext(runtimeSources.plugins, f.context);
    const listeners = new Set();
    const Native = Object.fromEntries(["View", "Text", "Modal", "SafeAreaView", "ScrollView", "TextInput", "Pressable"].map(key => [key, key]));
    let wrapperProvider;
    const registry = {
        registerComponent() {}, runApplication() {}, getAppKeys: () => [],
        setWrapperComponentProvider(provider) { wrapperProvider = provider; },
    };
    // react-native's AppRegistry is a lazy getter; merely capturing the module must not read it.
    Object.defineProperty(Native, "AppRegistry", { enumerable: true, get: () => registry });
    let renders = 0;
    const React = { Component: class Component { constructor(props) { this.props = props; } }, createElement(type, props, ...children) { return { type, props: { ...props, ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }; }, useState: () => [0, () => { renders++; }], useEffect: callback => { callback(); } };
    f.K.metro = { common: {}, findByProps() { return undefined; }, getAll() { return []; }, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
    f.K.patcher = { createScope() { return {
        before(method, target, callback) {
            const original = target[method];
            target[method] = function (...args) { callback(args); return original.apply(this, args); };
        },
        after(method, target, callback) {
            const original = target[method];
            target[method] = function (...args) { const result = original.apply(this, args); return callback(args, result) ?? result; };
        },
        unpatchAll() {},
    }; } };
    vm.runInContext(runtimeSources.ui, f.context);
    const result = f.K.ui.initialize();
    assert.equal(result.attached, false);
    assert.match(result.reason, /React, react-native, AppRegistry not found yet/);
    // The host's modules finish loading one by one; each is looked at as it arrives.
    for (const listener of listeners) listener(React);
    assert.equal(f.K.ui.status().react, true);
    assert.equal(f.K.ui.status().attached, false);
    for (const listener of listeners) listener(Native);
    assert.equal(f.K.ui.status().reactNative, true);
    assert.equal(f.K.ui.status().attached, false, "react-native's lazy AppRegistry getter was not read during capture");
    for (const listener of listeners) listener({ AppRegistry: registry });
    assert.equal(f.K.ui.status().attached, true);
    assert.equal(f.K.ui.status().reason, null);
    assert.equal(wrapperProvider.__korg, true);
    const Wrapper = registry.setWrapperComponentProvider && wrapperProvider({});
    assert.equal(Wrapper.name, "KorgWrapper");
    const wrapped = Wrapper({ initialProps: {}, children: "the app" });
    assert.equal(wrapped.type, Native.View);
    assert.equal(wrapped.props.children[0], "the app", "the original app remains visible");
    const guard = wrapped.props.children[1];
    assert.equal(guard.type.name, "KorgBoundary");
    const overlay = guard.props.children;
    assert.equal(overlay.type.name, "Overlay");
    overlay.type(overlay.props);
    await Promise.resolve();
    await Promise.resolve();
    const palette = f.K.themes.colors();
    await f.K.themes.select("paper");
    assert.notEqual(f.K.themes.colors(), palette);
    // Something else installing its own wrapper afterwards is combined with Korg's rather than replacing it.
    const theirs = () => function Theirs() {};
    registry.setWrapperComponentProvider(theirs);
    assert.equal(f.K.ui.status().composed, true);
    assert.notEqual(wrapperProvider, theirs);
    assert.equal(wrapperProvider.__korg, true);
    const Combined = wrapperProvider({ initialProps: { fromHost: true } });
    assert.equal(typeof Combined, "function");
    const initialProps = { fromHost: true };
    const combinedTree = Combined({ initialProps, children: "host root" });
    assert.equal(combinedTree.type.name, "KorgWrapper");
    assert.equal(combinedTree.props.initialProps, initialProps, "wrapper composition forwards React Native initialProps to Korg");
    assert.equal(combinedTree.props.children.type.name, "Theirs");
    assert.equal(combinedTree.props.children.props.initialProps, initialProps, "the previous wrapper receives the same initialProps");
});

test("real Metro release exports pick the lazy full react-native over partial exports, without reading its getters", () => {
    for (const separateRegistry of [false, true]) {
        const registrations = new Map();
        let wrapper;
        const registry = {
            registerComponent(name, provider) { registrations.set(name, provider); return name; },
            getAppKeys() { return [...registrations.keys()]; },
            runApplication(name, params) { const Root = registrations.get(name)(); const Wrapper = wrapper && wrapper(params); return { Root, Wrapper, render: Wrapper ? { type: Wrapper, props: { children: { type: Root, props: params } } } : null }; },
            setWrapperComponentProvider(provider) { wrapper = provider; },
        };
        const React = { createElement(type, props, ...children) { return { type, props: { ...props, ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }; }, useState() {}, useEffect() {} };
        const partial = { View: "partialView", Text: "partialText" };
        let dangerousReads = 0;
        const native = {};
        for (const [key, value] of Object.entries({ View: "View", Text: "Text", Pressable: "Pressable", Modal: "Modal", AppRegistry: registry })) {
            Object.defineProperty(native, key, { enumerable: true, get: () => { if (key === "AppRegistry" && separateRegistry) dangerousReads++; return value; } });
        }
        Object.defineProperty(native, "danger", { get() { dangerousReads++; throw Error("eager RN read"); } });
        const exports = [React, partial, native, registry];
        const runtimeModules = new Map();
        const metroRequire = id => exports[id];
        metroRequire.getModules = () => runtimeModules;
        function metroDefine(factory, id) {
            const module = { exports: {} };
            factory(context, metroRequire, value => value, value => value, module, module.exports, []);
            runtimeModules.set(id, { publicModule: module, exports: module.exports, isInitialized: true });
        }
        const context = vm.createContext({ console });
        context.__r = metroRequire;
        context.__d = metroDefine;
        for (const name of ["core", "metro", "patcher", "ui"]) vm.runInContext(runtimeSources[name], context);
        const K = context.__KORG_INTERNAL__;
        K.ui.initialize();
        assert.equal(K.ui.status().phase, "waiting");
        context.__r(0);
        context.__r(1);
        context.__r(2);
        assert.equal(K.ui.status().react, true);
        assert.equal(K.ui.status().reactNative, true, "the full react-native was chosen, not the partial export");
        context.__r(3);
        assert.equal(K.ui.status().attached, true, "AppRegistry attaches when its dedicated module finishes loading");
        assert.equal(K.ui.status().phase, "captured");
        assert.equal(K.ui.status().rootWrapped, false);
        assert.equal(registry.registerComponent("Root", () => function Root() {}), "Root");
        assert.equal(K.ui.status().phase, "captured");
        const started = registry.runApplication("Root", {});
        assert.equal(started.Wrapper.name, "KorgWrapper");
        assert.equal(K.ui.status().phase, "wrapped");
        assert.equal(context.__KORG_DIAGNOSTICS__.ui.rootWrapped, true);
        K.plugins = {};
        K.themes = {};
        const wrapped = started.render.type({ ...started.render.props, initialProps: {} });
        assert.equal(wrapped.type, "View");
        assert.equal(wrapped.props.children[0].type, started.Root);
        assert.equal(wrapped.props.children[1].type.name, "Overlay");
        assert.equal(dangerousReads, 0, "no lazy or unrelated React Native getter was read during capture");
        assert.equal(K.metro.lastError, undefined);
    }
});

// Behavior-faithful port of React Native 0.80's Libraries/Blob/URL.js (MIT, Meta): it is a string
// wrapper, not a WHATWG parser. It appends "/" to bare URLs and resolves relative URLs by concatenation.
const validateBaseUrl = url => /^(?:(?:(?:https?|ftp):)?\/\/)(?:(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z0-9\u00a1-\uffff][a-z0-9\u00a1-\uffff_-]{0,62})?[a-z0-9\u00a1-\uffff]\.)*(?:[a-z\u00a1-\uffff]{2,}\.?))(?::\d{2,5})?(?:[/?#]\S*)?$/.test(url);
class ReactNativeURL {
    constructor(url, base) {
        if (!base || validateBaseUrl(url)) {
            this._url = url;
            if (this._url.includes("#")) {
                const split = this._url.split("#");
                if (!split[0].split("://")[1].includes("/")) this._url = split.join("/#");
            }
            if (!this._url.endsWith("/") && !(this._url.includes("?") || this._url.includes("#"))) this._url += "/";
        } else {
            let baseUrl = typeof base === "string" ? base : base.toString();
            if (typeof base === "string" && !validateBaseUrl(baseUrl)) throw new TypeError(`Invalid base URL: ${baseUrl}`);
            if (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
            if (!url.startsWith("/")) url = `/${url}`;
            if (baseUrl.endsWith(url)) url = "";
            this._url = `${baseUrl}${url}`;
        }
    }
    get href() { return this._url; }
    get protocol() { const match = this._url.match(/^([a-zA-Z][a-zA-Z\d+\-.]*):/); return match ? `${match[1]}:` : ""; }
    toString() { return this._url; }
}

test("plugin URLs keep their exact spelling under React Native's URL polyfill", async () => {
    const requests = [];
    const f = fixture(async url => {
        requests.push(url);
        return response(url.endsWith("plugin.json") ? '{"name":"Demo","main":"./src/main.js"}' : bundle, url);
    }, { URL: ReactNativeURL });
    const direct = await f.plugins.install("https://example.test/dir/plugin.js", "bundle");
    assert.equal(direct.url, "https://example.test/dir/plugin.js");
    const manifest = await f.plugins.install("https://example.test/dir/plugin.json", "manifest");
    assert.equal(manifest.name, "Demo");
    assert.deepEqual(requests, ["https://example.test/dir/plugin.js", "https://example.test/dir/plugin.json", "https://example.test/dir/src/main.js"]);
    await f.plugins.update(direct.id);
    assert.equal(requests.at(-1), "https://example.test/dir/plugin.js");
    // Bare origins: both spellings reach the same resource, and the caller's spelling is kept.
    const root = await f.plugins.install("https://example.test", "bundle");
    assert.equal(root.url, "https://example.test");
});

// Older React Native releases (for example 0.73) also append "/" after a query string and throw from
// getters they never implemented, such as protocol.
class LegacyReactNativeURL extends ReactNativeURL {
    constructor(url, base) { super(url, base); if (!base && !this._url.endsWith("/")) this._url += "/"; }
    get protocol() { throw new Error("URL.protocol is not implemented"); }
}

test("plugin URLs with query strings survive older React Native URL implementations", async () => {
    const requests = [];
    const f = fixture(async url => {
        requests.push(url);
        return response(url.includes("plugin.json") ? '{"name":"Legacy","main":"index.js?token=abc"}' : bundle, url);
    }, { URL: LegacyReactNativeURL });
    const direct = await f.plugins.install("https://example.test/dir/plugin.js?v=1", "bundle");
    assert.equal(direct.url, "https://example.test/dir/plugin.js?v=1");
    await f.plugins.install("https://example.test/dir/plugin.json?cache=1", "manifest");
    assert.deepEqual(requests, ["https://example.test/dir/plugin.js?v=1", "https://example.test/dir/plugin.json?cache=1", "https://example.test/dir/index.js?token=abc"]);
    await assert.rejects(f.plugins.install("http://example.test/plugin.js?v=1", "bundle"), /Only HTTPS/);
    await assert.rejects(f.plugins.install("not a url", "bundle"), /HTTPS/);
});

test("install tolerates null options and a manifest main cannot leave its directory", async () => {
    const plain = fixture();
    const item = await plain.plugins.install("https://example.test/null.js", null);
    assert.equal(item.enabled, false);
    for (const main of ["%2e%2e/secret.js", ".%2e/secret.js", "%2E%2E/secret.js", "dir%5Csecret.js", "bad%00name.js", "%E0%A4%A.js"]) {
        const requests = [];
        const f = fixture(async url => { requests.push(url); return response(JSON.stringify({ name: "Escape", main }), url); });
        await assert.rejects(f.plugins.install("https://example.test/a/b/plugin.json", "manifest"), /relative bundle path/, main);
        assert.deepEqual(requests, ["https://example.test/a/b/plugin.json"], main);
    }
    const requests = [];
    const nested = fixture(async url => { requests.push(url); return response(url.includes("plugin.json") ? '{"name":"Nested","main":"dist/./index.js?v=2"}' : bundle, url); });
    await nested.plugins.install("https://example.test/a/b/plugin.json?cache=1", "manifest");
    assert.equal(requests.at(-1), "https://example.test/a/b/dist/index.js?v=2");
});
