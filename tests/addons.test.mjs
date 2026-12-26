import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { test } from "node:test";

const names = ["core", "metro", "patcher", "storage", "recovery", "compat", "vendetta", "themes", "discord-theme", "icon-lists", "looks", "builtins", "plugins", "catalog", "devtools"];
const sources = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(new URL(`../runtime/${name}.js`, import.meta.url), "utf8")])));
const plain = value => JSON.parse(JSON.stringify(value));
const STATE = "korg:korg.discord.themes:state";
const URL_A = "https://example.test/a.json";
const PLUGIN = "https://example.test/plugin.js";
const themeA = { spec: 2, name: "A", semanticColors: { TEXT_NORMAL: ["#abc", "hsl(0, 100%, 50%)"], BACKGROUND_PRIMARY: ["rgba(1, 2, 3, 0.5)"], TEXT_LINK: ["nonsense"] }, rawColors: { BRAND_500: "#00ff00", UNKNOWN: "#000000" } };

// Korg on a small stand-in for Discord: a module system, React, and the module that holds every color.
function start({ disk = new Map(), responses = {}, timers = [] } = {}) {
    const records = new Map();
    const paths = {};
    const require = id => records.get(id)?.publicModule.exports;
    require.getModules = () => records;
    const define = (factory, id) => {
        const module = { exports: {} };
        records.set(id, { publicModule: module, isInitialized: false });
        factory(null, require, value => value && value.default, value => value, module, module.exports, []);
        records.get(id).isInitialized = true;
    };
    const context = vm.createContext({
        console, URL, TextEncoder, AbortController, __r: require, __d: define,
        setTimeout: (callback, delay) => timers.push({ callback, delay }), clearTimeout() {},
        fetch: async url => ({ ok: url in responses, status: url in responses ? 200 : 404, url, headers: { get: () => null }, text: async () => responses[url], blob: async () => ({ size: responses[url].length, content: responses[url] }) }),
        FileReader: class { readAsDataURL(blob) { this.result = `data:font/ttf;base64,${Buffer.from(blob.content).toString("base64")}`; Promise.resolve().then(() => this.onload()); } },
        __KORG_NATIVE__: { report() {}, storage(operation, key, value) {
            if (operation === "get") return disk.has(key) ? disk.get(key) : undefined;
            if (operation === "set") disk.set(key, value); else if (operation === "remove") disk.delete(key); else return JSON.stringify([...disk.keys()]);
            return undefined;
        } },
    });
    for (const name of names) vm.runInContext(sources[name], context, { filename: `${name}.js` });
    const entry = (raw, opacity = 1) => ({ raw, opacity });
    const each = make => Object.fromEntries(["light", "dark", "darker", "midnight"].map(theme => [theme, make(theme)]));
    const tokens = {
        RawColor: { BLACK: "#000000", WHITE: "#ffffff", BRAND_500: "#5865f2" },
        SemanticColor: {
            TEXT_DEFAULT: each(theme => entry(theme === "light" ? "BLACK" : "WHITE")), BACKGROUND_BASE_LOWER: each(theme => entry(theme === "light" ? "WHITE" : "BLACK")),
            TEXT_LINK: each(() => entry("BRAND_500")), CONTROL_BRAND: each(() => entry("BRAND_500", 0.5)), BORDER_SUBTLE: each(() => entry("BLACK", 0.2)),
        },
    };
    const React = { createElement: (type, props, ...children) => ({ $$typeof: "element", type, props: { ...props, ...(children.length ? { children: children.length > 1 ? children : children[0] } : {}) } }),
        isValidElement: value => Boolean(value && value.$$typeof === "element"), useState: () => [0, () => {}], useEffect() {}, useReducer: () => [0, () => {}] };
    React.cloneElement = (element, props, ...children) => React.createElement(element.type, { ...element.props, ...props }, ...children);
    const publish = (id, exports) => context.__d((_g, _r, _d, _a, module) => { module.exports = exports; }, id);
    return { K: context.__KORG_INTERNAL__, context, disk, tokens, React, publish, paths, timers };
}
const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
const saved = theme => new Map([[STATE, JSON.stringify({ selected: URL_A, themes: { [URL_A]: { name: "A", description: "", data: theme } } })]]);

test("a selected theme recolors Discord's own tables as they load, mapping names Discord has replaced", () => {
    const host = start({ disk: saved(themeA) });
    host.publish(5, host.tokens);
    const { RawColor, SemanticColor } = host.tokens;
    const shown = (name, theme) => RawColor[SemanticColor[name][theme].raw];
    assert.equal(shown("TEXT_DEFAULT", "darker"), "#aabbcc");
    assert.equal(shown("TEXT_DEFAULT", "midnight"), "#aabbcc");
    assert.equal(shown("TEXT_DEFAULT", "light"), "#ff0000");
    assert.equal(shown("BACKGROUND_BASE_LOWER", "dark"), "#01020380");
    assert.equal(shown("BACKGROUND_BASE_LOWER", "light"), "#ffffff", "a color the theme does not give stays Discord's");
    assert.equal(shown("TEXT_LINK", "darker"), "#00ff00", "an unreadable color is ignored; the raw color still changes it");
    assert.equal("UNKNOWN" in RawColor, false);
    assert.deepEqual(plain(host.K.discordThemes.status()), { selected: URL_A, active: URL_A, restartNeeded: false, error: null });
    // What the loader reads for messages: everything that changed, with opacity folded in, and nothing else.
    assert.deepEqual(JSON.parse(host.disk.get("korg.theme:native")), {
        TEXT_DEFAULT: ["#aabbccff", "#ff0000ff"], BACKGROUND_BASE_LOWER: ["#01020380", null], TEXT_LINK: ["#00ff00ff", "#00ff00ff"], CONTROL_BRAND: ["#00ff0080", "#00ff0080"],
    });
});

test("themes install from a link, apply on the next start, and are refused when they are not themes", async () => {
    const host = start({ responses: { [URL_A]: JSON.stringify(themeA), "https://example.test/manifest.json": '{"name":"P","main":"index.js"}', "https://example.test/x.js": "module.exports = {}" } });
    host.publish(5, host.tokens);
    assert.equal(await host.K.discordThemes.install("https://example.test/manifest.json"), null);
    assert.equal(await host.K.discordThemes.install("https://example.test/x.js"), null);
    await assert.rejects(host.K.discordThemes.install("https://example.test/missing.json"), /404/);
    await assert.rejects(host.K.discordThemes.install("http://example.test/a.json"), /https/);
    const theme = await host.K.discordThemes.install(URL_A);
    await host.K.discordThemes.select(theme.id);
    assert.equal(host.tokens.RawColor.BRAND_500, "#5865f2", "screens already built keep their colors until the next start");
    assert.equal(host.K.discordThemes.status().restartNeeded, true);
    assert.equal(JSON.parse(host.disk.get("korg.theme:native")).TEXT_DEFAULT[0], "#aabbccff");
    const next = start({ disk: host.disk });
    next.publish(5, next.tokens);
    assert.equal(next.tokens.RawColor.BRAND_500, "#00ff00");
    await next.K.discordThemes.remove(URL_A);
    assert.equal(next.disk.has("korg.theme:native"), false);
    assert.deepEqual(plain(next.K.discordThemes.list()), []);
});

test("a theme's picture goes behind the message list, whose own background becomes see-through", () => {
    const host = start({ disk: saved({ ...themeA, background: { url: "https://example.test/a.png", blur: 3, alpha: 0.75 } }) });
    const { React, K } = host;
    host.publish(2, React);
    host.publish(3, { View: {}, Text: {}, ImageBackground: "ImageBackground", AppRegistry: {} });
    host.publish(5, host.tokens);
    const memo = { type: () => React.createElement("Fragment", {}, React.createElement("Chat", { HACK_fixModalInteraction: true, style: "own" }), "label") };
    host.context.__d((_g, _r, _d, _a, module) => { module.exports = { default: memo }; }, 6);
    K.metro.paths.set("modules/messages/native/MessagesRenderer.tsx", 6);
    host.publish(7, { later: true });
    const shown = memo.type();
    assert.equal(shown.type, "ImageBackground");
    assert.deepEqual(plain([shown.props.source, shown.props.blurRadius]), [{ uri: "https://example.test/a.png" }, 3]);
    const [chat, label] = shown.props.children.props.children;
    assert.deepEqual(plain(chat.props.style), ["own", { backgroundColor: "#01020340" }]);
    assert.equal(label, "label");
});

test("two short starts in a row pause plugins and the theme, and a start that lasts clears the count", async () => {
    const plugin = { ...Object.fromEntries(saved(themeA)) };
    const disk = new Map(Object.entries(plugin));
    const first = start({ disk });
    first.K.recovery.appStarted();
    const second = start({ disk });
    assert.equal(second.K.recovery.active, false);
    second.K.recovery.appStarted();
    const third = start({ disk });
    assert.equal(third.K.recovery.active, true);
    third.publish(5, third.tokens);
    assert.equal(third.tokens.RawColor.BRAND_500, "#5865f2");
    third.K.recovery.appStarted();
    const fourth = start({ disk });
    assert.equal(fourth.K.recovery.active, false, "the pause lasts one start");
    fourth.K.recovery.appStarted();
    fourth.timers.at(-1).callback();
    assert.equal(disk.has("korg.recovery:starts"), false);
});

test("a plugin that ends the app while starting is turned off by name on the next start", async () => {
    const responses = { [PLUGIN]: "module.exports = { onLoad() { globalThis.ran = (globalThis.ran || 0) + 1; } }" };
    const host = start({ responses });
    const { id } = await host.K.plugins.install(PLUGIN);
    await host.K.plugins.setEnabled(id, true);
    assert.equal(host.context.ran, 1);
    assert.equal(host.disk.has("korg.recovery:starting"), false);
    host.disk.set("korg.recovery:starting", id);
    const next = start({ disk: host.disk });
    await next.K.plugins.initialize();
    assert.equal(next.context.ran, undefined);
    const [item] = next.K.plugins.list();
    assert.equal(item.enabled, false);
    assert.match(item.error, /turned it off/);
});

test("Vendetta plugins get metro, patcher, storage and utils, and a missing target is noted instead of fatal", async () => {
    const source = `(function(exports, metro, patcher, plugin) {
        const target = metro.findByProps("sendThing");
        plugin.storage.count ??= 0;
        const undo = [patcher.after("sendThing", target, (args, result) => result + args[0]), patcher.before("gone", undefined, () => {})];
        plugin.storage.count++;
        exports.onUnload = () => undo.forEach(stop => stop());
        return exports;
    })({}, vendetta.metro, vendetta.patcher, vendetta.plugin);`;
    const host = start({ responses: { [PLUGIN]: source } });
    host.publish(2, host.React);
    const target = { sendThing: value => value };
    host.publish(8, target);
    const { id } = await host.K.plugins.install(PLUGIN);
    await host.K.plugins.setEnabled(id, true);
    assert.equal(target.sendThing(2), 4);
    assert.equal(host.K.plugins.list()[0].partial, true);
    await host.K.plugins.setEnabled(id, false);
    assert.equal(target.sendThing(2), 2);
    await settle();
    assert.ok([...host.disk].some(([key, value]) => key.includes("count") || value.includes('"count":1')));
});

test("the catalog lists usable entries, working ones first, and tries again after a failure", async () => {
    const list = "https://raw.githubusercontent.com/Purple-EyeZ/Plugins-List/refs/heads/main/src/plugins-data.json";
    const responses = {};
    const { K } = start({ responses });
    await assert.rejects(K.catalog.load("plugins"), /404/);
    responses[list] = JSON.stringify([
        { name: "Broken", status: "broken", installUrl: "https://example.test/b/", authors: ["Ann"] }, { name: "Good", status: "working", installUrl: "https://example.test/g/", description: "Counts things", authors: [{ name: "Bo" }] },
        { name: "Copy", status: "working", installUrl: "https://example.test/g/" }, { name: "Unsafe", installUrl: "http://example.test/" }, null, { name: 5 },
    ]);
    const items = await K.catalog.load("plugins");
    assert.deepEqual(plain(items.map(item => [item.name, item.status, item.authors])), [["Good", "working", "Bo"], ["Broken", "broken", "Ann"]]);
    assert.deepEqual(plain(K.catalog.search(items, "bo COUNTS").map(item => item.name)), ["Good"]);
});

test("an icon pack replaces only the icons it has, at once and after a restart", async () => {
    const responses = {
        "https://raw.githubusercontent.com/nexpid/ThemesPlus/main/iconpacks/list.json": JSON.stringify({ list: [
            { id: "p", name: "Pack", load: "https://raw.githubusercontent.com/me/icons/main/Packs/One/", suffix: "@2x", credits: { authors: [{ name: "Ann" }] } }, { id: "x", name: "Elsewhere", load: "https://example.test/x/" }] }),
        "https://api.github.com/repos/me/icons/git/trees/main:Packs/One?recursive=1": JSON.stringify({ tree: [{ type: "blob", path: "images/native/ic a@2x.png" }, { type: "blob", path: "readme.md" }, { type: "tree", path: "images" }] }),
    };
    const host = start({ responses });
    const packs = await host.K.looks.iconPacks();
    assert.deepEqual(plain(packs.map(pack => pack.name)), ["Pack"]);
    let transform;
    const resolve = Object.assign(() => {}, { addCustomSourceTransformer(callback) { transform = callback; } });
    const asset = { type: "png", httpServerLocation: "/assets/images/native", name: "ic a", width: 24, height: 20 };
    host.publish(80, { default: resolve });
    assert.equal(transform({ asset }), null);
    await host.K.looks.selectIcons(packs[0]);
    assert.ok(transform({ asset }).uri.startsWith(packs[0].load));
    const next = start({ disk: host.disk });
    next.publish(80, { default: resolve });
    assert.match(next.K.looks.describe(), /none drawn yet/);
    assert.deepEqual(plain(transform({ asset })), { uri: "https://raw.githubusercontent.com/me/icons/main/Packs/One/images/native/ic%20a@2x.png", width: 24, height: 20, scale: 1 });
    assert.equal(transform({ asset: { ...asset, name: "other" } }), null);
    assert.match(next.K.looks.describe(), /^Icons: Pack, 1 pictures; in use/);
    const plumpy = "https://raw.githubusercontent.com/Rairof/discord-iconpacks/main/Packs/Plumpy/";
    await next.K.looks.selectIcons({ id: "k", name: "Known", load: plumpy, suffix: "" });
    const bell = { ...asset, httpServerLocation: "/assets/design/components/Icon/native/redesign/generated/images", name: "BellIcon" };
    assert.equal(transform({ asset: bell }).uri, `${plumpy}design/components/Icon/native/redesign/generated/images/BellIcon.png`, "a known pack needs no file list from GitHub");
    await next.K.looks.selectIcons(null);
    assert.equal(next.disk.has("korg.icons:selected"), false);
});

test("a font is saved once per file for the loader, and a failed download changes nothing", async () => {
    const host = start({ responses: { "https://example.test/r.ttf": "regular" } });
    const { looks } = host.K;
    assert.equal(looks.parseFont(themeA), null);
    const font = looks.parseFont({ spec: 1, name: "Mine", main: { "ggsans-Normal": "https://example.test/r.ttf", "ggsans-Medium": "https://example.test/r.ttf", "ggsans-Bold": "http://example.test/b.ttf" } });
    await looks.selectFont(font);
    assert.deepEqual(JSON.parse(host.disk.get("korg.font:files")), { files: [Buffer.from("regular").toString("base64")], names: { "ggsans-Normal": 0, "ggsans-Medium": 0 } });
    await assert.rejects(looks.selectFont({ name: "Gone", main: { "ggsans-Normal": "https://example.test/gone.ttf" } }), /404/);
    const { download } = host.K;
    let made = 0;
    host.K.download = async (_url, read) => read({ headers: { get: () => String(17 * 1024 * 1024) }, blob: async () => { made++; return {}; } });
    await assert.rejects(looks.selectFont(font), /too large/);
    assert.equal(made, 0, "a font that is too large is refused before it is read");
    host.K.download = download;
    assert.equal(looks.status().font, "Mine");
    await looks.selectFont(null);
    assert.equal(host.disk.has("korg.font:files"), false);
});

test("built-in switches: tracking is dropped, links are cleaned, and typing is hidden, each only while on", async () => {
    const host = start();
    const { builtins } = host.K;
    const sent = [];
    const http = { get() {}, post: (request, done) => { sent.push(request.url); return Promise.resolve("real"); }, put() {}, patch() {}, del() {} };
    host.publish(10, { ...http, HTTP: http });
    assert.equal((await http.post({ url: "/science" })).status, 204);
    assert.equal((await http.post({ url: "https://discord.com/api/v9/metrics/v2" })).status, 204);
    assert.equal(await http.post({ url: "/channels/1/messages" }), "real");
    builtins.set("tracking", false);
    await http.post({ url: "/science" });
    assert.deepEqual(sent, ["/channels/1/messages", "/science"]);
    assert.equal(start({ disk: host.disk }).K.builtins.list()[0].enabled, false, "the choice is kept");
    let typed = 0;
    const typing = { startTyping() { typed++; }, stopTyping() {} };
    host.publish(11, { default: typing });
    typing.startTyping("1");
    builtins.set("typing", true);
    typing.startTyping("1");
    assert.equal(typed, 1);
    const clean = builtins.cleanLinks;
    assert.equal(clean("see https://a.test/p?utm_source=x&id=5#top and [b](https://b.test/?igsh=1)."), "see https://a.test/p?id=5#top and [b](https://b.test/).");
    assert.equal(clean("https://x.com/a/status/1?s=20&t=abc"), "https://x.com/a/status/1");
    assert.equal(clean("https://a.test/?s=words&t=5"), "https://a.test/?s=words&t=5");
    assert.equal(clean("[a](https://a.test/?utm_source=1)[b](https://b.test/?id=2)"), "[a](https://a.test/)[b](https://b.test/?id=2)");
    assert.equal(clean("See https://a.test/?utm_source=x. **https://b.test/?igsh=1** https://c.test/?id=1."), "See https://a.test/. **https://b.test/** https://c.test/?id=1.");
});

test("messages other people delete or edit stay readable, and your own act as usual", async () => {
    const host = start();
    const messages = { 1: { id: "1", content: "one", author: { id: "you" }, state: "SENT" }, 2: { id: "2", content: "two", author: { id: "me" }, state: "SENT" } };
    const store = (name, methods) => ({ default: { getName: () => name, addChangeListener() {}, ...methods } });
    const dispatched = [];
    let intercept;
    host.publish(20, store("MessageStore", { getMessage: (_channel, id) => messages[id] }));
    host.publish(21, store("UserStore", { getCurrentUser: () => ({ id: "me" }) }));
    host.publish(22, { default: { dispatch(action) { if (!intercept(action)) dispatched.push(action); }, addInterceptor(callback) { intercept = callback; }, subscribe() {} } });
    const { dispatch } = host.context.__r(22).default;
    const remove = id => dispatch({ type: "MESSAGE_DELETE", channelId: "9", id });
    remove("1");
    assert.equal(dispatched.pop().type, "MESSAGE_DELETE", "off unless asked for");
    host.K.builtins.set("deleted", true);
    host.K.builtins.set("edited", true);
    remove("2");
    assert.equal(dispatched.pop().type, "MESSAGE_DELETE");
    remove("1");
    await settle();
    const kept = dispatched.pop();
    assert.deepEqual([kept.type, kept.message.content], ["MESSAGE_UPDATE", "one\n-# Deleted message"]);
    assert.equal(dispatched.length, 0);
    messages[1].content = kept.message.content;
    remove("1");
    assert.equal(dispatched.pop().type, "MESSAGE_DELETE", "a kept message can be dismissed");
    messages[1].content = "one";
    const edit = content => { dispatch({ type: "MESSAGE_UPDATE", message: { id: "1", channel_id: "9", content, edited_timestamp: "now" } }); messages[1].content = dispatched.pop().message.content; return messages[1].content; };
    assert.equal(edit("uno"), "one\n-# Before an edit\nuno");
    assert.equal(edit("uno"), "one\n-# Before an edit\nuno", "an update that changes nothing adds nothing");
    assert.equal(edit("eins"), "one\n-# Before an edit\nuno\n-# Before an edit\neins");
});

test("the console runs code with the plugin API, and a plugin written on the phone is saved and restarted", async () => {
    const host = start();
    const { devtools, plugins } = host.K;
    assert.equal(await devtools.run("1 + 1"), 2);
    await devtools.run("const x = typeof vendetta.metro.findByProps; return x");
    await devtools.run("missing.thing");
    assert.deepEqual(plain(devtools.entries.map(entry => entry.level)), ["input", "result", "input", "result", "input", "error"]);
    assert.equal(devtools.entries[3].text, "function");
    const loop = { name: "a", get boom() { throw Error("read"); } };
    loop.self = loop;
    assert.equal(devtools.inspect(loop), '{ name: "a", boom: [getter], self: [seen above] }');
    const { id } = await plugins.write({ name: "Mine", source: "({ onLoad() { globalThis.version = 1; } })" });
    await plugins.setEnabled(id, true);
    await plugins.write({ id, name: "Mine", source: "({ onLoad() { globalThis.version = 2; } })" });
    assert.equal(host.context.version, 2);
    await assert.rejects(plugins.write({ id, name: "Mine", source: "({ onLoad() { throw Error('bad'); } })" }), /bad/);
    assert.match(plugins.getSource(id), /version = 2/);
    await assert.rejects(plugins.update(id), /written here/);
    const next = start({ disk: host.disk });
    await next.K.plugins.initialize();
    assert.equal(next.context.version, 2);
});

test("a plugin that starts another one while starting does not wait for it forever", async () => {
    const other = "https://example.test/other.js";
    const host = start({ responses: { [other]: "({ onLoad() { globalThis.other = true; } })", [PLUGIN]: `({ async onLoad() { await vendetta.plugins.startPlugin("${other}"); globalThis.first = true; } })` } });
    const { plugins } = host.K;
    await plugins.install(other);
    const { id } = await plugins.install(PLUGIN);
    await plugins.setEnabled(id, true);
    await plugins.remove("nothing");
    assert.deepEqual([host.context.first, host.context.other], [true, true]);
});

test("plugin storage keeps what was written before it loaded, and says when it could not load", async () => {
    const { storage } = start().K.vendetta.createForPlugin({ id: "t", name: "t" }, { id: "t", patcher: {} }).api;
    let saved;
    const store = storage.wrapSync(storage.createStorage({ get: async () => ({ old: 1, both: "saved" }), set: async value => { saved = plain(value); } }));
    store.both = "early";
    await storage.awaitSyncWrapper(store);
    await settle();
    assert.deepEqual([store.old, store.both], [1, "early"]);
    assert.deepEqual(saved, { old: 1, both: "early" });
    await assert.rejects(storage.awaitSyncWrapper(storage.wrapSync(Promise.reject(new Error("damaged")))), /damaged/);
});

test("theme changes made at once all count, and an updated copy of the theme in use asks for a restart", async () => {
    const host = start({ disk: saved(themeA), responses: { [URL_A]: JSON.stringify(themeA), "https://example.test/b.json": JSON.stringify({ ...themeA, name: "B" }) } });
    host.publish(5, host.tokens);
    const { discordThemes } = host.K;
    assert.equal(discordThemes.status().restartNeeded, false);
    await Promise.all([discordThemes.install(URL_A), discordThemes.install("https://example.test/b.json")]);
    assert.deepEqual(plain(discordThemes.list().map(theme => theme.name)), ["A", "B"]);
    assert.equal(discordThemes.status().restartNeeded, true);
});

test("work a plugin asks for while starting runs in order, and a start that returns its own undo is kept", async () => {
    const other = "https://example.test/other/";
    const host = start({ responses: {
        [`${other}manifest.json`]: JSON.stringify({ name: "Other", main: "index.js" }), [`${other}index.js`]: "({ onLoad() {} })",
        [PLUGIN]: `({ async onLoad() { await vendetta.plugins.installPlugin("${other}", false); await vendetta.plugins.startPlugin("${other}"); } })`,
        "https://example.test/undo/manifest.json": JSON.stringify({ name: "Undo", main: "index.js" }),
        "https://example.test/undo/index.js": "(() => { globalThis.log = ['start']; return () => { globalThis.log.push('stop'); }; })",
    } });
    const { plugins } = host.K;
    const item = await plugins.install(PLUGIN);
    await plugins.setEnabled(item.id, true);
    for (let turn = 0; turn < 20; turn++) await settle();
    assert.equal(plugins.list().find(entry => entry.name === "Other").enabled, true);
    const undo = await plugins.install("https://example.test/undo/", { kind: "manifest" });
    await plugins.setEnabled(undo.id, true);
    assert.deepEqual(plain(host.context.log), ["start"]);
    await plugins.setEnabled(undo.id, false);
    assert.deepEqual(plain(host.context.log), ["start", "stop"]);
});

test("a slow save never overwrites a newer one, and a font that is only half saved is put back", async () => {
    const font = name => ({ name, main: { "ggsans-Normal": `https://example.test/${name}.ttf` } });
    const host = start({ responses: { "https://example.test/One.ttf": "one", "https://example.test/Two.ttf": "two" } });
    const releases = [];
    const written = [];
    const storage = await host.K.vendetta.createStorage({ get: async () => ({}), set: value => new Promise(resolve => releases.push(() => { written.push(plain(value)); resolve(); })) });
    storage.a = 1; await settle();
    storage.a = 2; await settle();
    assert.equal(releases.length, 1, "the second save waits");
    releases[0](); await settle();
    releases[1](); await settle();
    assert.deepEqual(written, [{ a: 1 }, { a: 2 }]);
    await host.K.looks.selectFont(font("One"));
    const before = host.disk.get("korg.font:files");
    const set = host.disk.set.bind(host.disk);
    host.disk.set = (key, value) => { if (key === "korg.font:selected") throw new Error("full"); return set(key, value); };
    await assert.rejects(host.K.looks.selectFont(font("Two")), /full/);
    assert.equal(host.disk.get("korg.font:files"), before);
    assert.equal(host.K.looks.status().font, "One");
});

test("a patch that hides the original's error behind its own still lets that error through, without a second call", () => {
    const { K } = start();
    let calls = 0;
    const target = { run() { calls++; throw new Error("original"); } };
    K.patcher.createScope("wrap").instead("run", target, (args, original) => { try { return original(...args); } catch { throw new Error("wrapped"); } });
    assert.throws(() => target.run(), /original/);
    assert.equal(calls, 1);
});

test("a plugin that needs one part Discord removed still starts with the rest, and one that needs only that says so", async () => {
    const lost = 'const { Gone } = vendetta.metro.findByProps("Gone"); vendetta.patcher.after("type", Gone, () => {});';
    const [some, none] = ["https://example.test/some.js", "https://example.test/none.js"];
    const host = start({ responses: {
        [some]: `({ onLoad() { const target = vendetta.metro.findByProps("sendThing"); vendetta.patcher.after("sendThing", target, (_args, result) => result + 1); ${lost} this.drawn = React.createElement(Gone); } })`,
        [none]: `({ onLoad() { ${lost} } })`,
    } });
    host.publish(2, host.React);
    const target = { sendThing: value => value };
    host.publish(8, target);
    const { plugins } = host.K;
    const { id } = await plugins.install(some);
    await plugins.setEnabled(id, true);
    assert.equal(target.sendThing(1), 2, "patched once, although the plugin was started twice");
    assert.equal(plugins.list()[0].partial, true);
    await plugins.setEnabled(id, false);
    assert.equal(target.sendThing(1), 1);
    const other = await plugins.install(none);
    await assert.rejects(plugins.setEnabled(other.id, true), /no longer exist/);
});

test("names Discord moved apart or replaced still answer plugins, and patches reach the real module", () => {
    const host = start();
    host.publish(2, host.React);
    const colors = { TEXT_DEFAULT: { id: 1 }, BACKGROUND_BASE_LOW: { id: 2 } };
    host.publish(5, { SemanticColor: {}, default: { colors, internal: { resolveSemanticColor: () => "#123456" } } });
    const group = { TableRowGroup() {} };
    const icon = { TableRowIcon() {} };
    const [guild, close] = [{ transitionToGuild: value => value }, { getHeaderCloseButton: () => "x" }];
    [group, icon, guild, close, { Navigator() {} }].forEach((exports, index) => host.publish(30 + index, exports));
    const { api, missing } = host.K.vendetta.createForPlugin({ id: "t", name: "t" }, host.K.createCompatibility("t"));
    assert.equal(api.ui.semanticColors.TEXT_NORMAL, colors.TEXT_DEFAULT);
    assert.deepEqual(Object.keys(colors), ["TEXT_DEFAULT", "BACKGROUND_BASE_LOW"], "Discord's own list of colors looks the same");
    const parts = api.metro.findByProps("TableRowGroup");
    assert.equal(parts.TableRowGroup, group.TableRowGroup);
    const drawn = parts.TableRowIcon({ variant: "blurple", source: 1 });
    assert.deepEqual([drawn.type, drawn.props.variant, drawn.props.source], [icon.TableRowIcon, "default", 1]);
    const both = api.metro.findByProps("transitionToGuild", "getHeaderCloseButton");
    const stop = api.patcher.after("transitionToGuild", both, (_args, result) => result * 2);
    assert.equal(guild.transitionToGuild(2), 4);
    stop();
    assert.equal(api.metro.findByProps("getRenderCloseButton").getRenderCloseButton(), "x");
    assert.equal(typeof api.metro.findByName("Navigator"), "function");
    assert.deepEqual(plain(missing), []);
});

test("built-in switches for replies, blocked people, typing, effects, vibration and lost friends", () => {
    const host = start();
    const { builtins } = host.K;
    const store = (name, methods) => ({ default: { getName: () => name, addChangeListener() {}, ...methods } });
    let intercept;
    let taps = 0;
    const toasts = [];
    host.K.vendetta.showToast = text => toasts.push(text);
    host.publish(20, store("UserStore", { getUser: id => ({ username: `user${id}` }) }));
    host.publish(21, store("RelationshipStore", { isBlocked: id => id === "bad" }));
    host.publish(22, { default: { dispatch() {}, addInterceptor(callback) { intercept = callback; }, subscribe() {} } });
    const friends = { addRelationship() {}, removeRelationship() {}, removeFriend() {}, blockUser() {} };
    host.publish(23, { default: friends });
    const haptics = { HapticFeedbackTypes: {}, triggerHapticFeedback() { taps++; } };
    host.publish(24, haptics);
    const message = author => ({ author: { id: author } });
    const run = () => {
        const reply = { type: "CREATE_PENDING_REPLY", shouldMention: true };
        const page = { type: "LOAD_MESSAGES_SUCCESS", messages: [message("bad"), message("ok")] };
        const all = { type: "LOAD_MESSAGES_SUCCESS", messages: [message("bad"), message("bad"), message("bad")] };
        [reply, page, all].forEach(action => assert.equal(intercept(action), false));
        intercept({ type: "RELATIONSHIP_REMOVE", relationship: { id: "7", type: 1 } });
        intercept({ type: "RELATIONSHIP_REMOVE", relationship: { id: "8", type: 3 } });
        haptics.triggerHapticFeedback("tap");
        return [reply.shouldMention, page.messages.length, all.messages.length, intercept({ type: "TYPING_START" }), intercept({ type: "BURST_REACTION_EFFECT_PLAY" }),
            intercept({ type: "MESSAGE_CREATE", message: message("bad") }), intercept({ type: "MESSAGE_CREATE", message: message("ok") }), taps, toasts.length];
    };
    assert.deepEqual(run(), [true, 2, 3, false, false, false, false, 1, 0], "nothing changes while they are off");
    for (const id of ["quietReplies", "blocked", "othersTyping", "superReactions", "vibration", "unfriended"]) builtins.set(id, true);
    assert.deepEqual(run(), [false, 1, 1, true, true, true, false, 1, 1]);
    assert.deepEqual(toasts, ["user7 is no longer your friend"]);
    friends.removeFriend("9");
    intercept({ type: "RELATIONSHIP_REMOVE", relationship: { id: "9", type: 1 } });
    assert.equal(toasts.length, 1, "a friend you removed yourself needs no note");
});

test("a web page is not taken for a plugin", async () => {
    const host = start({ responses: { "https://example.test/page": "<!doctype html><p>Hi</p>" } });
    await assert.rejects(host.K.plugins.install("https://example.test/page", { kind: "bundle" }), /web page/);
    assert.equal(host.K.plugins.list().length, 0);
});

test("a long run of slashes in a plugin's code doesn't hold up its start, and an ending comment is still allowed", async () => {
    const code = "({ onLoad() { globalThis.slashes = (globalThis.slashes || 0) + 1; } })";
    const host = start({ responses: { "https://example.test/a.js": `${code}; // one\n// two`, "https://example.test/b.js": `var x = 1;${"/".repeat(5000)}\nmodule.exports = ${code}` } });
    for (const name of ["a", "b"]) {
        const { id } = await host.K.plugins.install(`https://example.test/${name}.js`, { kind: "bundle" });
        const began = Date.now();
        await host.K.plugins.setEnabled(id, true);
        assert.ok(Date.now() - began < 1000);
    }
    assert.equal(host.context.slashes, 2);
});
