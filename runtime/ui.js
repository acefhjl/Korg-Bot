(function (K) {
    "use strict";

    // The host's React, react-native and AppRegistry. Each is recognised by a cheap check on the module that has just
    // finished loading, so attaching costs nothing per module. (An earlier build searched every module again on each
    // module load, which made start-up quadratic.)
    let React;
    let Native;
    let registry;
    let patchScope;
    let providerInstalled = false;
    let listening = false;
    let subscriptions = false;
    let capturing = false;
    let retrying = false;
    let lastPalette = null;
    let loading;
    let backendWasAvailable = false;
    let preferencesRequested = false;
    let heartbeatPending = false;
    let heartbeatTicks = 0;
    let boundary;
    const subscribers = new Set();
    const hostState = {
        attached: false, phase: "waiting", rootWrapped: false, reason: "Waiting for React Native application registry",
        react: false, reactNative: false, registry: "", composed: false, registered: [], ran: [], renders: 0, mounted: false, overlayError: "",
    };
    function status() { return { ...hostState, registered: hostState.registered.slice(), ran: hostState.ran.slice(), settings: settingsStatus() }; }
    const names = list => (list.length ? list.join(", ") : "none");
    // The lines the diagnostics screen shows: what Korg found, what it did, and how far the app got.
    function describe() {
        const s = hostState;
        const lines = [
            `Host: React ${s.react ? "found" : "missing"}, react-native ${s.reactNative ? "found" : "missing"}, AppRegistry ${s.registry ? `found (${s.registry})` : "missing"}`,
            `Root: wrapper ${s.attached ? (s.composed ? "installed, combined with another" : "installed") : "not installed"}; apps registered: ${names(s.registered)}; apps run: ${names(s.ran)}`,
            `Overlay: phase=${s.phase}; ${s.renders ? "rendered" : "not rendered"}${s.mounted ? ", mounted" : ""}${s.overlayError ? `; ERROR ${s.overlayError}` : ""}`,
            `Settings: ${settingsEntry.row ? "Korg row added" : "Korg row not added"}${settingsEntry.section ? ", Korg section in the list" : ""} (${settingsEntry.note})`,
        ];
        if (s.reason) lines.push(`UI note: ${s.reason}`);
        return lines;
    }
    function report() {
        if (K.runtime && K.runtime.ui) Object.assign(K.runtime.ui, hostState);
        if (K.reportStatus) K.reportStatus();
    }
    // The loader's own diagnostics button covers part of Discord's header. It hides while Korg's controls are on screen
    // and comes back if they fail.
    const bridge = globalThis.__KORG_NATIVE__;
    const canOpenDiagnostics = Boolean(bridge && typeof bridge.report === "function");
    function tellControls(state) {
        if (canOpenDiagnostics) { try { bridge.report(`controls\n${state}`); } catch { /* The button just stays. */ } }
    }
    // Explains why the UI is not attached yet; reported only when the explanation changes.
    function note(reason) {
        if (hostState.reason === reason) return;
        hostState.reason = reason;
        report();
    }
    const state = { visible: false, url: "", notice: "", failed: false, plugins: [], theme: "discord", busy: false, settingsId: null, openPlugin: null, removing: null, stack: [], catalog: null, tools: { code: "" }, editor: null };

    // ---- Discord's own settings screen ------------------------------------------------------------------------------
    // Discord's settings are data driven: SETTING_RENDERER_CONFIG maps a key to what a row does, and `createList` builds
    // the sections that name those keys. Korg adds one route row and one section, so its settings open from the
    // place a user looks for settings instead of only from the floating control. It is a route, not a pressable that shows
    // a Modal: Discord pushes it on its own settings stack like any other page, whereas a Modal owned by the app's root
    // cannot be presented by iOS while Discord is itself presenting something from that root.
    const SETTINGS_ROW = "KORG_SETTINGS";
    const SETTINGS_SECTION = "Korg";
    let settingsConfigModule;
    let settingsListModule;
    let settingsPatches;
    const settingsEntry = { row: false, section: false, note: "waiting for Discord's settings modules" };
    function settingsStatus() { return { row: settingsEntry.row, section: settingsEntry.section, note: settingsEntry.note }; }
    function noteSettings(note) {
        if (settingsEntry.note === note) return;
        settingsEntry.note = note;
        report();
    }
    // Discord reads `useTitle` when it draws the row and names the page, `parent` when it searches, and
    // `screen` when it builds the settings navigator (every route row becomes a page there).
    function settingsRow() {
        const title = () => "Korg";
        return { type: "route", title, useTitle: title, parent: null, screen: { route: SETTINGS_ROW, getComponent: () => SettingsPage } };
    }
    // Plugins open pages of their own by going to one of these names with `title` and `render`.
    const CUSTOM_PAGES = ["VendettaCustomPage", "BUNNY_CUSTOM_PAGE"];
    function CustomPage({ route, navigation }) {
        const { title, render: Page, ...options } = route && route.params || {};
        React.useEffect(() => { if (navigation && navigation.setOptions) navigation.setOptions({ ...options, title: title || "" }); }, []);
        return Page ? React.createElement(K.vendetta.components.ErrorBoundary, null, React.createElement(React.Suspense, { fallback: null }, React.createElement(Page))) : null;
    }
    // The config Discord sees is always the same object, updated in place: a plugin that wraps
    // SETTING_RENDERER_CONFIG itself keeps a reference and spreads it on every read, so later rows must land in it.
    function adoptSettingRenderers(module, config) {
        if (settingsConfigModule) return;
        settingsConfigModule = module;
        let original = config;
        const live = {};
        function rebuild() {
            try {
                Object.keys(live).forEach(key => { delete live[key]; });
                Object.assign(live, original);
                live[SETTINGS_ROW] = settingsRow();
                CUSTOM_PAGES.forEach(name => { live[name] = { type: "route", title: () => "", useTitle: () => "", parent: null, screen: { route: name, getComponent: () => CustomPage } }; });
                Object.keys(PAGES).forEach(name => { live[pageRoute(name)] = { type: "route", title: () => "", useTitle: () => "", parent: null, screen: { route: pageRoute(name), getComponent: () => KorgPage } }; });
            } catch (error) { noteSettings(`settings row failed: ${String(error && error.message || error)}`); }
        }
        rebuild();
        try {
            Object.defineProperty(module, "SETTING_RENDERER_CONFIG", {
                enumerable: true, configurable: true,
                get: () => live,
                set: value => { if (value === live) return; original = value; rebuild(); report(); },
            });
            settingsEntry.row = true;
            noteSettings("row added to Discord settings");
        } catch (error) {
            settingsConfigModule = undefined;
            noteSettings(`settings row failed: ${String(error && error.message || error)}`);
        }
    }
    // The section goes into the root settings list only: that is the one that holds Discord's ACCOUNT row.
    function adoptSettingList(module) {
        if (settingsListModule || !K.patcher) return;
        settingsListModule = module;
        try {
            settingsPatches = settingsPatches || K.patcher.createScope("korg-settings-entry");
            settingsPatches.after("createList", module, args => {
                const config = args && args[0];
                const sections = config && config.sections;
                if (!Array.isArray(sections)) return;
                const holds = (section, key) => Boolean(section && Array.isArray(section.settings) && section.settings.indexOf(key) >= 0);
                if (!sections.some(section => holds(section, "ACCOUNT"))) return;
                if (sections.some(section => section && (section.label === SETTINGS_SECTION || holds(section, SETTINGS_ROW)))) {
                    settingsEntry.section = true;
                    return;
                }
                const anchor = sections.findIndex(section => holds(section, "ACCOUNT"));
                sections.splice(anchor + 1, 0, { label: SETTINGS_SECTION, title: SETTINGS_SECTION, settings: [SETTINGS_ROW] });
                settingsEntry.section = true;
                noteSettings(settingsEntry.row ? "row and section added to Discord settings" : "section added before the row");
                report();
            });
            noteSettings("waiting for Discord to build its settings list");
        } catch (error) {
            settingsListModule = undefined;
            noteSettings(`settings section failed: ${String(error && error.message || error)}`);
        }
    }
    // One descriptor look per module that finishes loading, so this costs nothing per module and never initializes one.
    function considerSettings(exports) {
        if (!isObject(exports) || (settingsConfigModule && settingsListModule)) return;
        try {
            if (!settingsConfigModule && ownKey(exports, "SETTING_RENDERER_CONFIG")) {
                let config = ownValue(exports, "SETTING_RENDERER_CONFIG");
                // Only this named export is read through its getter; other modules stay untouched.
                if (config === undefined) { try { config = exports.SETTING_RENDERER_CONFIG; } catch { config = undefined; } }
                if (isObject(config) && !Array.isArray(config)) adoptSettingRenderers(exports, config);
            }
            if (!settingsListModule && typeof ownValue(exports, "createList") === "function") adoptSettingList(exports);
        } catch (error) { noteSettings(`settings lookup failed: ${String(error && error.message || error)}`); }
    }

    // ---- Recognising the host's modules without reading anything that could run host code --------------------------
    const isObject = value => value !== null && (typeof value === "object" || typeof value === "function");
    function ownValue(object, key) {
        try {
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            return descriptor && "value" in descriptor ? descriptor.value : undefined;
        } catch { return undefined; }
    }
    // react-native's index defines its exports as lazy getters; asking whether one exists must not call it.
    function ownKey(object, key) {
        try { return Object.getOwnPropertyDescriptor(object, key) !== undefined; } catch { return false; }
    }
    // A native module (an engine host object) reports a descriptor for any name at all, so it would pass every check here.
    const claimsEverything = value => ownKey(value, "__korg_absent__");
    const looksLikeReact = value => isObject(value) && ["createElement", "useState", "useEffect"].every(key => typeof ownValue(value, key) === "function");
    const looksLikeNative = value => isObject(value) && !claimsEverything(value) && ["AppRegistry", "View", "Text", "Pressable", "Modal"].every(key => ownKey(value, key));
    const looksLikeRegistry = value => isObject(value) && ["registerComponent", "runApplication", "setWrapperComponentProvider"].every(key => typeof ownValue(value, key) === "function");
    function adoptReact(value) { React = value; hostState.react = true; if (K.metro && K.metro.prefer) K.metro.prefer("React", value); }
    function adoptNative(value) { Native = value; hostState.reactNative = true; if (K.metro && K.metro.prefer) K.metro.prefer("ReactNative", value); }
    function adoptRegistry(value, source) { registry = value; hostState.registry = source; }
    // Looks at one module's exports, and at the two places an AppRegistry export hides: `default` and `.AppRegistry`.
    function considerExports(exports) {
        if (!isObject(exports) || (React && Native && registry)) return;
        for (const candidate of [exports, ownValue(exports, "default"), ownValue(exports, "AppRegistry")]) {
            if (!isObject(candidate)) continue;
            if (!React && looksLikeReact(candidate)) adoptReact(candidate);
            if (!Native && looksLikeNative(candidate)) adoptNative(candidate);
            if (!registry && looksLikeRegistry(candidate)) adoptRegistry(candidate, "module");
        }
    }
    // React Native's AppRegistry module also stores the registry in a global. Watching that global finds the registry
    // at the moment it is created, and works even if Metro's hooks were installed too late to see the module.
    function considerGlobalRegistry(value) {
        if (registry || !isObject(value)) return;
        let usable = false;
        try { usable = typeof value.registerComponent === "function" && typeof value.setWrapperComponentProvider === "function"; } catch { usable = false; }
        if (usable) { adoptRegistry(value, "RN$AppRegistry"); progress(); }
    }
    function watchRegistryGlobal() {
        try {
            const descriptor = Object.getOwnPropertyDescriptor(globalThis, "RN$AppRegistry");
            if (descriptor) { if ("value" in descriptor) considerGlobalRegistry(descriptor.value); return; }
            Object.defineProperty(globalThis, "RN$AppRegistry", {
                configurable: true,
                enumerable: true,
                get() { return undefined; },
                set(value) {
                    // Become an ordinary property again first: the native side reads this global to start the app.
                    Object.defineProperty(globalThis, "RN$AppRegistry", { value, writable: true, configurable: true, enumerable: true });
                    try { considerGlobalRegistry(value); } catch (error) { K.log.warn("Korg could not inspect AppRegistry", error); }
                },
            });
        } catch (error) { K.log.warn("Korg could not watch RN$AppRegistry", error); }
    }
    // Slower, broader search for anything still missing. Only runs from a timer or a render, never during module loading.
    function resolveHost() {
        const supplied = K.ui && K.ui.modules;
        if (supplied) {
            if (!React && supplied.react) adoptReact(supplied.react);
            if (!Native && supplied["react-native"]) adoptNative(supplied["react-native"]);
        }
        if ((!React || !Native || !registry) && K.metro && typeof K.metro.getAll === "function") {
            let modules = [];
            try { modules = K.metro.getAll(); } catch { modules = []; }
            for (const exports of modules) {
                considerExports(exports);
                if (React && Native && registry) break;
            }
        }
        const find = (...properties) => { try { return K.metro && K.metro.findByProps ? K.metro.findByProps(...properties) : undefined; } catch { return undefined; } };
        if (!React) { const found = find("createElement", "useState", "useEffect"); if (found) adoptReact(found); }
        if (!Native) { const found = find("View", "Text", "AppRegistry"); if (found) adoptNative(found); }
        if (!registry) { const found = find("registerComponent", "getAppKeys", "setWrapperComponentProvider"); if (found) adoptRegistry(found, "module scan"); }
        if (!registry && Native) {
            // Reading a lazy export can start module initialization, which is only safe from here.
            try { const candidate = Native.AppRegistry; if (isObject(candidate) && typeof candidate.setWrapperComponentProvider === "function") adoptRegistry(candidate, "react-native export"); } catch { /* Not available yet. */ }
        }
        progress();
    }

    function update(values) {
        Object.assign(state, values);
        for (const listener of subscribers) {
            try { listener(); } catch (error) { K.log.warn("UI subscriber failed", error); }
        }
    }
    function colors() { return K.themes.colors(); }
    function notifyTheme(palette, theme) {
        if (theme === state.theme && palette === lastPalette) return;
        lastPalette = palette;
        state.theme = theme;
        update({});
    }
    function useState() {
        const [, render] = React.useState(0);
        return render;
    }
    function subscribeRender(render) {
        React.useEffect(() => {
            const listener = () => render(value => value + 1);
            subscribers.add(listener);
            return () => subscribers.delete(listener);
        }, []);
    }
    async function perform(callback, done) {
        if (state.busy) return;
        update({ busy: true, notice: "Working…", failed: false });
        try { await callback(); update({ notice: typeof done === "function" ? done() : done || "" }); }
        catch (error) { update({ notice: String(error && error.message || error), failed: true }); }
        finally { update({ busy: false, plugins: K.plugins.list() }); }
    }
    // Black or white, whichever reads better on the given #RRGGBB color.
    function textOn(color) {
        const value = parseInt(color.slice(1), 16);
        const brightness = ((value >> 16) * 299 + ((value >> 8) & 255) * 587 + (value & 255) * 114) / 1000;
        return brightness > 150 ? "#000000" : "#FFFFFF";
    }
    const pressable = () => Native.Pressable || Native.TouchableOpacity || Native.View;
    function Button(props) {
        const palette = colors();
        const disabled = Boolean(props.disabled || state.busy);
        return React.createElement(pressable(), {
            onPress: disabled ? undefined : props.onPress, disabled, accessibilityRole: "button", accessibilityLabel: props.label,
            accessibilityState: { disabled },
            style: { minHeight: 44, paddingVertical: 11, paddingHorizontal: 16, borderRadius: 22, justifyContent: "center", backgroundColor: palette.accent, opacity: disabled ? 0.5 : 1, ...props.style },
        }, React.createElement(Native.Text, { style: { color: textOn(palette.accent), fontSize: 16, fontWeight: "600", textAlign: "center" } }, props.title));
    }
    function Text(props) {
        const palette = colors();
        return React.createElement(Native.Text, { style: { color: props.muted ? palette.muted : palette.text, fontSize: props.muted ? 14 : 16, lineHeight: props.muted ? 19 : 21, ...props.style } }, props.children);
    }
    // A titled group of rows on one rounded card, the way Discord's own settings are laid out.
    function Section(props) {
        const palette = colors();
        const rows = [].concat(props.children).flat().filter(Boolean);
        return React.createElement(Native.View, { style: { marginBottom: 28 } },
            props.title ? React.createElement(Text, { muted: true, style: { marginBottom: 8, fontWeight: "500" } }, props.title) : null,
            React.createElement(Native.View, { style: { borderRadius: 16, overflow: "hidden", backgroundColor: palette.surface } },
                rows.map((row, index) => React.createElement(Native.View, { key: row.key || String(index), style: index ? { borderTopWidth: 1, borderColor: palette.border } : null }, row))),
            props.note ? React.createElement(Text, { muted: true, style: { marginTop: 8 } }, props.note) : null);
    }
    // One tappable line: a label, and something small at the right edge.
    function Row(props) {
        const palette = colors();
        return React.createElement(pressable(), {
            onPress: state.busy ? undefined : props.onPress, disabled: state.busy, accessibilityRole: "button",
            accessibilityState: { disabled: state.busy, selected: Boolean(props.selected) },
            style: { minHeight: 52, paddingHorizontal: 16, flexDirection: "row", alignItems: "center" },
        }, props.dot ? React.createElement(Native.View, { style: { width: 20, height: 20, borderRadius: 10, marginRight: 14, backgroundColor: props.dot } }) : null,
        React.createElement(Native.View, { style: { flex: 1, paddingVertical: props.detail ? 10 : 0 } },
            React.createElement(Native.Text, { style: { color: props.danger ? "#F2555A" : palette.text, fontSize: 16 } }, props.title),
            props.detail ? React.createElement(Text, { muted: true }, props.detail) : null),
        props.mark ? React.createElement(Native.Text, { style: { color: props.selected ? palette.text : palette.muted, fontSize: 20 } }, props.mark) : null);
    }
    function PluginRow({ item }) {
        const palette = colors();
        const View = Native.View;
        const toggle = () => perform(() => K.plugins.setEnabled(item.id, !item.enabled));
        return React.createElement(View, null,
            React.createElement(View, { style: { minHeight: 52, paddingHorizontal: 16, paddingVertical: 10, flexDirection: "row", alignItems: "center" } },
                React.createElement(pressable(), { style: { flex: 1, marginRight: 12 }, accessibilityRole: "button", onPress: () => update({ openPlugin: state.openPlugin === item.id ? null : item.id, removing: null }) },
                    React.createElement(Text, null, item.name),
                    React.createElement(Text, { muted: true }, item.description || (item.enabled ? "On" : "Off")),
                    item.partial && item.active ? React.createElement(Text, { muted: true, style: { color: "#F0B232" } }, "Parts of this plugin don't work with this version of Discord.") : null),
                Native.Switch ? React.createElement(Native.Switch, { value: Boolean(item.enabled), disabled: state.busy, onValueChange: toggle, accessibilityLabel: item.name, trackColor: { true: palette.accent } })
                    : React.createElement(Button, { title: item.enabled ? "Turn off" : "Turn on", onPress: toggle })),
            item.error ? React.createElement(Text, { muted: true, style: { color: "#F2555A", paddingHorizontal: 16, paddingBottom: 10 } }, item.error) : null,
            state.openPlugin === item.id ? React.createElement(View, null,
                item.hasSettings ? React.createElement(Row, { title: "Plugin settings", mark: "›", onPress: () => go("settings", item.name, { settingsId: item.id }) }) : null,
                item.local ? React.createElement(Row, { title: "Edit code", mark: "›", onPress: () => go("editor", "Edit plugin", { editor: { id: item.id, title: item.name, code: K.plugins.getSource(item.id) } }) })
                    : React.createElement(Row, { title: "Check for an update", onPress: () => perform(() => K.plugins.update(item.id), `${item.name} is up to date.`) }),
                // Removing deletes the plugin at once, so it takes a second tap.
                React.createElement(Row, { danger: true, title: state.removing === item.id ? "Tap again to remove" : "Remove", onPress: () => {
                    if (state.removing !== item.id) { update({ removing: item.id }); return undefined; }
                    return perform(async () => { await K.plugins.remove(item.id); update({ removing: null, openPlugin: null }); }, `${item.name} was removed.`);
                } })) : null);
    }
    // A plugin link names a script, a manifest file, or the folder that holds a manifest. People often drop the slash
    // that ends a folder's link, so a last part without a file extension is taken for a folder.
    function pluginSource(link) {
        const url = link.trim();
        const [path] = url.split(/[?#]/);
        const last = path.split("/").slice(3).pop();
        const folder = last !== undefined && !last.includes(".") && path === url;
        return { url: folder && last ? `${url}/` : url, given: folder && last ? url : null, kind: folder || /\.json$/i.test(path) ? "manifest" : "bundle" };
    }
    async function addPlugin(source) {
        try { return await K.plugins.install(source.url, { kind: source.kind }); }
        catch (error) {
            // No folder there after all: the link can be the plugin itself.
            if (!source.given || !/\(HTTP \d/.test(String(error && error.message))) throw error;
            try { return await K.plugins.install(source.given, { kind: "bundle" }); } catch { throw error; }
        }
    }
    async function addFont(source) {
        if (!K.looks || source.kind !== "manifest" || source.url.split(/[?#]/)[0].endsWith("/")) return false;
        const text = await K.download(source.url, response => response.text());
        let font = null;
        try { font = K.looks.parseFont(JSON.parse(text)); } catch { /* Not JSON, so not a font. */ }
        if (font) await K.looks.selectFont(font);
        return Boolean(font);
    }
    async function addFrom(link) {
        const source = pluginSource(link);
        // Themes and plugins share the box: a JSON file that holds colors is a theme.
        const [path] = source.url.split(/[?#]/);
        const theme = /(?:\/|\.js)$/i.test(path) || !K.discordThemes ? null : await K.discordThemes.install(source.url);
        if (theme) await K.discordThemes.select(theme.id);
        else if (await addFont(source)) return "Font added. Close Discord and open it again to see it.";
        else await addPlugin(source);
        return theme ? "Theme added. Close Discord and open it again to see it." : "Plugin added. Turn it on with its switch.";
    }
    // ---- Developer tools --------------------------------------------------------------------------------------------
    const STARTER = `({
  onLoad() {
    // Runs when the plugin is turned on.
    vendetta.ui.toasts.showToast("Hello from my plugin");
  },
  onUnload() {
    // Undo what onLoad did.
  }
})`;
    const MONOSPACE = { fontFamily: "Menlo", fontSize: 13 };
    const LEVELS = { error: "#F2555A", warn: "#F0B232", input: "#5865F2" };
    function CodeInput(props) {
        const palette = colors();
        return React.createElement(Native.TextInput, { multiline: true, editable: !state.busy, value: props.value, onChangeText: props.onChange, placeholder: props.placeholder, placeholderTextColor: palette.muted, autoCapitalize: "none", autoCorrect: false,
            spellCheck: false, smartInsertDelete: false, accessibilityLabel: props.label, textAlignVertical: "top",
            style: { ...MONOSPACE, color: palette.text, backgroundColor: palette.background, borderRadius: 12, padding: 12, minHeight: props.height, maxHeight: props.height * 2, marginBottom: 12 } });
    }
    function Editor() {
        const palette = colors();
        const { editor } = state;
        if (!editor) return null;
        const change = next => update({ editor: { ...state.editor, ...next } });
        return React.createElement(Scroll, null,
            React.createElement(Section, { title: "Code", note: "The code gets the Vendetta plugin API as vendetta. Saving restarts the plugin if it's on." },
                React.createElement(Native.View, { style: { padding: 16 } },
                    React.createElement(Native.TextInput, { editable: !state.busy, value: editor.title, onChangeText: title => change({ title }), placeholder: "Name", placeholderTextColor: palette.muted, autoCorrect: false, accessibilityLabel: "Plugin name",
                        style: { color: palette.text, backgroundColor: palette.background, borderRadius: 12, fontSize: 16, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 12 } }),
                    React.createElement(CodeInput, { value: editor.code, onChange: code => change({ code }), label: "Plugin code", height: 260 }),
                    React.createElement(Button, { title: "Save", onPress: () => perform(async () => {
                        const saved = await K.plugins.write({ id: state.editor.id, name: state.editor.title, source: state.editor.code });
                        change({ id: saved.id });
                    }, "Saved. Turn it on with its switch on the Plugins page.") }), React.createElement(Notice))));
    }
    function DeveloperTools() {
        const palette = colors();
        const { tools } = state;
        const change = next => update({ tools: { ...state.tools, ...next } });
        // New console lines redraw Korg only while this page is open.
        React.useEffect(() => { state.toolsOpen = true; return () => { state.toolsOpen = false; }; }, []);
        const lines = K.devtools.entries.slice(-60).reverse();
        return React.createElement(Scroll, null,
            React.createElement(Section, { title: "Run code", note: "Runs inside Discord right away. Never paste code someone sent you: it could take over your account." },
                React.createElement(Native.View, { style: { padding: 16 } },
                    React.createElement(CodeInput, { value: tools.code, onChange: code => change({ code }), label: "Code to run", placeholder: "vendetta.metro.findByStoreName(\"UserStore\").getCurrentUser()", height: 80 }),
                    React.createElement(Button, { title: "Run", disabled: !tools.code.trim(), onPress: () => { K.devtools.run(state.tools.code); } }))),
            React.createElement(Section, { title: "Plugins" },
                React.createElement(Row, { title: "Write a plugin", mark: "›", onPress: () => go("editor", "New plugin", { editor: { id: null, title: "", code: STARTER } }) })),
            React.createElement(Section, { title: "Console", note: "Newest first. Recording started when you first opened this page." },
                lines.length ? React.createElement(Row, { key: "clear", title: "Clear", onPress: () => { K.devtools.clear(); update({}); } }) : null,
                lines.length ? lines.map(line => React.createElement(Native.Text, { key: String(line.id), selectable: true, style: { ...MONOSPACE, color: LEVELS[line.level] || palette.text, paddingHorizontal: 16, paddingVertical: 8 } }, line.level === "input" ? `> ${line.text}` : line.text))
                    : React.createElement(Text, { muted: true, style: { padding: 16 } }, "Nothing yet.")));
    }
    // ---- The community lists ----------------------------------------------------------------------------------------
    const PAGE = 30;
    function browse(kind) {
        const request = {};
        update({ catalog: { kind, request, items: null, error: null, query: "", shown: PAGE } });
        const show = change => { if (state.catalog && state.catalog.request === request) update({ catalog: { ...state.catalog, ...change } }); };
        const list = kind === "icons" ? K.looks.iconPacks() : kind === "fonts" ? Promise.resolve(K.looks.fonts()) : K.catalog.load(kind);
        list.then(items => show({ items }), error => show({ error: String(error && error.message || error) }));
    }
    function CatalogRow({ item, kind, installed }) {
        const palette = colors();
        const add = () => perform(async () => {
            if (kind === "plugins") { await addPlugin(pluginSource(item.url)); return; }
            const theme = await K.discordThemes.install(item.url);
            if (!theme) throw new Error("That link no longer holds a theme.");
            await K.discordThemes.select(theme.id);
        }, kind === "plugins" ? `${item.name} was added. Go back to turn it on with its switch.` : `${item.name} was added. Close Discord and open it again to see it.`);
        const caution = item.warning || (item.status === "broken" ? "The list says this one is broken." : "");
        return React.createElement(Native.View, { style: { paddingHorizontal: 16, paddingVertical: 12, flexDirection: "row", alignItems: "center" } },
            React.createElement(Native.View, { style: { flex: 1, marginRight: 12 } },
                React.createElement(Text, null, item.name),
                item.authors ? React.createElement(Text, { muted: true }, `by ${item.authors}`) : null,
                item.description ? React.createElement(Text, { muted: true }, item.description) : null,
                caution ? React.createElement(Text, { muted: true, style: { color: "#F0B232" } }, caution) : null),
            installed ? React.createElement(Native.Text, { style: { color: palette.muted, fontSize: 15 } }, "Added") : React.createElement(Button, { title: "Add", onPress: add }));
    }
    // Icon packs and fonts: one choice each, with Discord's own at the top.
    function Choices() {
        const { kind, items, error } = state.catalog;
        const looks = K.looks.status();
        const icons = kind === "icons";
        const selected = icons ? looks.icons : looks.font;
        const choose = item => perform(() => icons ? K.looks.selectIcons(item) : K.looks.selectFont(item), icons ? "Icons change as you move around Discord. To change the ones already on screen, close Discord and open it again." : "Close Discord and open it again to see the change.");
        const rows = [null, ...(items || [])];
        if (selected && items && !items.some(item => item.name === selected)) rows.splice(1, 0, { name: selected, added: true });
        return React.createElement(Scroll, null,
            state.busy ? React.createElement(Text, { muted: true, style: { marginBottom: 16 } }, "Downloading…")
                : state.notice ? React.createElement(Text, { style: { marginBottom: 16, ...(state.failed ? { color: "#F2555A" } : null) } }, state.notice) : null,
            React.createElement(Section, { note: icons ? "Other people made these. Icons a pack doesn't have stay Discord's, and the pictures load from the internet the first time you see them." : "To use another font, paste its link on the Themes page." },
                rows.map(item => React.createElement(Row, { key: item ? item.name : "none", title: item ? item.name : icons ? "Discord's own icons" : "Discord's own font", detail: item ? item.description : null,
                    selected: item ? item.name === selected : !selected, mark: (item ? item.name === selected : !selected) ? "✓" : "", onPress: item && item.added ? undefined : () => choose(item) })),
                error ? React.createElement(Row, { key: "error", title: `${error}. Try again`, onPress: () => browse(kind) }) : !items ? React.createElement(Text, { key: "loading", muted: true, style: { padding: 16 } }, "Loading…") : null));
    }
    function Catalog() {
        const palette = colors();
        const { kind, items, error, query, shown } = state.catalog;
        const change = next => update({ catalog: { ...state.catalog, ...next } });
        const found = items ? K.catalog.search(items, query) : [];
        const sources = new Set(kind === "plugins" ? state.plugins.flatMap(item => [item.inputUrl, item.manifestUrl, item.url]) : K.discordThemes.list().map(theme => theme.id));
        const has = item => sources.has(item.url) || kind === "plugins" && sources.has(pluginSource(item.url).url);
        return React.createElement(Scroll, null,
            Native.TextInput && items ? React.createElement(Native.TextInput, { value: query, onChangeText: text => change({ query: text, shown: PAGE }), placeholder: "Search", placeholderTextColor: palette.muted,
                autoCapitalize: "none", autoCorrect: false, accessibilityLabel: `Search ${kind}`,
                style: { color: palette.text, backgroundColor: palette.surface, borderRadius: 12, fontSize: 16, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 16 } }) : null,
            state.notice ? React.createElement(Text, { style: { marginBottom: 16, ...(state.failed ? { color: "#F2555A" } : null) } }, state.notice) : null,
            React.createElement(Section, { note: kind === "plugins" ? "Other people made these, and Korg hasn't checked them. A plugin can read and change anything in your Discord, so only add ones you trust." : "Other people made these." },
                error ? React.createElement(Row, { title: `${error}. Try again`, onPress: () => browse(kind) })
                    : !items ? React.createElement(Text, { muted: true, style: { padding: 16 } }, "Loading…")
                        : !found.length ? React.createElement(Text, { muted: true, style: { padding: 16 } }, "Nothing matches that search.")
                            : found.slice(0, shown).map(item => React.createElement(CatalogRow, { key: item.url, item, kind, installed: has(item) })),
                found.length > shown ? React.createElement(Row, { key: "more", title: "Show more", onPress: () => change({ shown: shown + PAGE }) }) : null));
    }
    // ---- Korg's pages -----------------------------------------------------------------------------------------------
    // Inside Discord's settings every page is one of Discord's own: it slides in, with Discord's title and back arrow. The
    // sheet that the K control opens has no such navigator, so it keeps its own stack of the same pages.
    const PAGES = { plugins: Plugins, themes: Themes, switches: Switches, color: KorgColor, list: List, settings: PluginSettings, editor: Editor, tools: DeveloperTools };
    let navigator;
    function pageRoute(name) { return `KORG_PAGE_${name.toUpperCase()}`; }
    function go(name, title, values) {
        update({ ...values, notice: "", failed: false, removing: null });
        if (state.visible || !navigator) update({ stack: [...state.stack, { name, title }] });
        else navigator.navigate(pageRoute(name), { page: name, title });
    }
    function back() { update({ stack: state.stack.slice(0, -1), notice: "", removing: null }); }
    function openList(kind, title) { go("list", title); browse(kind); }
    function close() { if (!state.busy) update({ visible: false, stack: [] }); }
    function open() { update({ visible: true, stack: [] }); }
    function Scroll({ children }) {
        return React.createElement(Native.ScrollView || Native.View, Native.ScrollView ? { keyboardShouldPersistTaps: "handled", showsVerticalScrollIndicator: false } : null,
            children, React.createElement(Native.View, { style: { height: 48 } }));
    }
    function Notice() {
        return state.notice ? React.createElement(Text, { muted: true, style: { marginTop: 10, ...(state.failed ? { color: "#F2555A" } : null) } }, state.notice) : null;
    }
    function List() {
        if (!state.catalog) return null;
        return React.createElement(state.catalog.kind === "icons" || state.catalog.kind === "fonts" ? Choices : Catalog);
    }
    function PluginSettings() {
        const settings = state.settingsId && K.plugins.getSettings(state.settingsId);
        if (!settings) return React.createElement(Text, { muted: true, style: { padding: 16 } }, "Turn this plugin on to see its settings.");
        return typeof settings === "function" ? React.createElement(settings) : React.isValidElement(settings) ? settings : React.createElement(Text, null, JSON.stringify(settings));
    }
    function AddLink({ note, label }) {
        const palette = colors();
        const View = Native.View;
        const add = () => perform(async () => {
            const added = await addFrom(state.url);
            update({ url: "", added });
        }, () => state.added);
        return React.createElement(Section, { title: "Add from a link", note },
                Native.TextInput ? React.createElement(View, { style: { padding: 16 } },
                    React.createElement(Native.TextInput, { value: state.url, editable: !state.busy, onChangeText: url => { if (!state.busy) update({ url }); },
                        placeholder: "Paste a link", placeholderTextColor: palette.muted, autoCapitalize: "none", autoCorrect: false, keyboardType: "url", accessibilityLabel: label,
                        style: { color: palette.text, backgroundColor: palette.background, borderRadius: 12, fontSize: 16, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 12 } }),
                    React.createElement(Button, { title: "Add", disabled: !state.url.trim(), onPress: add }),
                    React.createElement(Notice))
                    : React.createElement(Text, { muted: true, style: { padding: 16 } }, "Plugins can't be added in this version of Discord."));
    }
    function Plugins() {
        return React.createElement(Scroll, null,
            K.catalog ? React.createElement(Section, null, React.createElement(Row, { title: "Browse plugins", mark: "›", onPress: () => openList("plugins", "Browse plugins") })) : null,
            React.createElement(Section, { title: "Your plugins" },
                state.plugins.length ? state.plugins.map(item => React.createElement(PluginRow, { key: item.id, item }))
                    : React.createElement(Text, { muted: true, style: { padding: 16 } }, "You don't have any plugins yet.")),
            React.createElement(AddLink, { label: "Plugin link", note: "Works with Vendetta and Bunny links. A plugin can read and change anything in your Discord, so only add ones you trust. New plugins start turned off." }));
    }
    function Themes() {
        const themes = K.discordThemes.list();
        const themeState = K.discordThemes.status();
        return React.createElement(Scroll, null,
            K.catalog ? React.createElement(Section, null, React.createElement(Row, { title: "Browse themes", mark: "›", onPress: () => openList("themes", "Browse themes") })) : null,
            React.createElement(Section, { title: "Your themes", note: themeState.error ? `The theme couldn't be used: ${themeState.error}` : themeState.restartNeeded ? "Close Discord and open it again to see the change." : null },
                React.createElement(Row, { key: "none", title: "Discord's own colors", selected: !themeState.selected, mark: themeState.selected ? "" : "✓", onPress: () => perform(() => K.discordThemes.select(null)) }),
                themes.map(theme => React.createElement(Row, { key: theme.id, title: theme.name, selected: theme.selected, mark: theme.selected ? "✓" : "", onPress: () => perform(() => K.discordThemes.select(theme.id)) })),
                themeState.selected ? React.createElement(Row, { key: "remove", danger: true, title: state.removing === themeState.selected ? "Tap again to remove" : "Remove the selected theme", onPress: () => {
                    if (state.removing !== themeState.selected) { update({ removing: themeState.selected }); return undefined; }
                    return perform(async () => { await K.discordThemes.remove(themeState.selected); update({ removing: null }); });
                } }) : null),
            React.createElement(AddLink, { label: "Theme or font link", note: "Works with links to Vendetta and Bunny themes and fonts." }));
    }
    function Switches() {
        const palette = colors();
        const View = Native.View;
        const paused = K.recovery && K.recovery.active;
        const items = K.builtins.list();
        const line = item => {
            const toggle = () => perform(() => K.builtins.set(item.id, !item.enabled));
            return React.createElement(View, { key: item.id, style: { minHeight: 52, paddingHorizontal: 16, paddingVertical: 10, flexDirection: "row", alignItems: "center" } },
                React.createElement(View, { style: { flex: 1, marginRight: 12 } }, React.createElement(Text, null, item.name), React.createElement(Text, { muted: true }, item.description)),
                Native.Switch ? React.createElement(Native.Switch, { value: item.enabled, disabled: state.busy || paused, onValueChange: toggle, accessibilityLabel: item.name, trackColor: { true: palette.accent } })
                    : React.createElement(Button, { title: item.enabled ? "Turn off" : "Turn on", onPress: toggle }));
        };
        return React.createElement(Scroll, null,
            state.failed ? React.createElement(Notice) : null,
            [...new Set(items.map(item => item.group))].map(group => React.createElement(Section, { key: group, title: group }, items.filter(item => item.group === group).map(line))));
    }
    function KorgColor() {
        return React.createElement(Scroll, null,
            state.failed ? React.createElement(Notice) : null,
            React.createElement(Section, { note: "Changes Korg's own pages and the K button. To recolor Discord itself, add a theme." },
                Object.keys(K.themes.palettes).map(name => React.createElement(Row, { key: name, title: name[0].toUpperCase() + name.slice(1), dot: K.themes.palettes[name].accent,
                    selected: name === state.theme, mark: name === state.theme ? "✓" : "", onPress: () => perform(() => K.themes.select(name)) }))));
    }
    // The first page: what Korg can do, one row each, with what is on now.
    function Main() {
        const pluginStatus = K.plugins.status ? K.plugins.status() : {};
        const themeStatus = K.themes.status ? K.themes.status() : {};
        const loadError = pluginStatus.error || themeStatus.error;
        const paused = K.recovery && K.recovery.active;
        const looks = K.looks ? K.looks.status() : {};
        const theme = K.discordThemes ? K.discordThemes.list().find(item => item.selected) : null;
        const count = list => { const on = list.filter(item => item.enabled).length; return on ? `${on} on` : "None on"; };
        return React.createElement(Scroll, null,
            state.failed ? React.createElement(Notice) : null,
            loadError ? React.createElement(Section, { title: "Something went wrong", note: String(loadError) },
                React.createElement(Row, { title: "Your saved settings didn't load. Try again", onPress: () => perform(retry) })) : null,
            paused ? React.createElement(Section, { title: "Plugins and theme are paused", note: "Discord closed soon after opening twice in a row, so Korg left them off this time. Turn off anything you added recently before you continue." },
                React.createElement(Row, { title: "Turn plugins back on", onPress: () => perform(() => K.plugins.resume()) })) : null,
            React.createElement(Section, null,
                React.createElement(Row, { title: "Plugins", detail: state.plugins.length ? count(state.plugins) : "None added", mark: "›", onPress: () => go("plugins", "Plugins") }),
                K.discordThemes ? React.createElement(Row, { title: "Themes", detail: theme ? theme.name : "Discord's own colors", mark: "›", onPress: () => go("themes", "Themes") }) : null,
                K.looks ? React.createElement(Row, { title: "Icon packs", detail: looks.icons || "Discord's own icons", mark: "›", onPress: () => openList("icons", "Icon packs") }) : null,
                K.looks ? React.createElement(Row, { title: "Fonts", detail: looks.font || "Discord's own font", mark: "›", onPress: () => openList("fonts", "Fonts") }) : null,
                K.builtins ? React.createElement(Row, { title: "Built-in switches", detail: count(K.builtins.list()), mark: "›", onPress: () => go("switches", "Built-in switches") }) : null),
            React.createElement(Section, null,
                React.createElement(Row, { title: "Korg's color", mark: "›", onPress: () => go("color", "Korg's color") }),
                K.devtools && Native.TextInput ? React.createElement(Row, { title: "Developer tools", mark: "›", onPress: () => { K.devtools.record(); go("tools", "Developer tools"); } }) : null,
                canOpenDiagnostics ? React.createElement(Row, { title: "Show diagnostics", detail: "Technical details to copy when something isn't working", mark: "›", onPress: () => tellControls("diagnostics") }) : null));
    }
    // Draws one page and draws it again whenever Korg's state changes.
    function Content({ page }) {
        const render = useState();
        subscribeRender(render);
        return React.createElement(PAGES[page] || Main);
    }
    function Settings() {
        const render = useState();
        subscribeRender(render);
        const palette = colors();
        const View = Native.View;
        const top = state.stack[state.stack.length - 1];
        const panel = React.createElement(Native.SafeAreaView || View, { style: { flex: 1, backgroundColor: palette.background } },
            React.createElement(View, { style: { flex: 1, paddingHorizontal: 16, paddingTop: 12 } },
                React.createElement(View, { style: { flexDirection: "row", alignItems: "center", marginBottom: 20 } },
                    top ? React.createElement(Button, { title: "‹", label: "Back", onPress: back, style: { marginRight: 12 } }) : null,
                    React.createElement(Native.Text, { numberOfLines: 1, style: { flex: 1, color: palette.text, fontSize: 24, fontWeight: "700" } }, top ? top.title : "Korg"),
                    React.createElement(Button, { title: "Done", onPress: close })),
                React.createElement(View, { style: { flex: 1 } }, React.createElement(Content, { key: top ? top.name : "main", page: top && top.name }))));
        if (Native.Modal) return React.createElement(Native.Modal, { visible: state.visible, animationType: "slide", onRequestClose: close }, panel);
        return state.visible ? React.createElement(View, { style: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } }, panel) : null;
    }
    // The pages Discord's settings navigator shows. Discord draws the header and the back button.
    function framed(page) {
        const Guard = getBoundary();
        const content = React.createElement(Content, { page });
        const failed = React.createElement(Text, null, "This page could not be drawn. The Korg diagnostics button has the details.");
        // A plugin's own settings bring their own margins.
        return React.createElement(Native.View, { style: { flex: 1, paddingHorizontal: page === "settings" ? 0 : 16, paddingTop: page === "settings" ? 0 : 20, backgroundColor: colors().background } },
            Guard ? React.createElement(Guard, { fallback: failed }, content) : content);
    }
    function SettingsPage({ navigation }) {
        const render = useState();
        subscribeRender(render);
        navigator = navigation && typeof navigation.navigate === "function" ? navigation : undefined;
        // Without a navigator to push onto, the pages take turns in this one, with a way back.
        const top = !navigator && !state.visible && state.stack[state.stack.length - 1];
        if (!top) return framed();
        return React.createElement(Native.View, { style: { flex: 1, backgroundColor: colors().background } },
            React.createElement(Row, { title: "‹ Back", onPress: back }), framed(top.name));
    }
    function KorgPage({ route, navigation }) {
        const render = useState();
        subscribeRender(render);
        const { page, title } = route && route.params || {};
        React.useEffect(() => { if (navigation && navigation.setOptions) navigation.setOptions({ title: title || "Korg" }); }, []);
        return framed(page);
    }
    // ---- The wrapper the app is rendered inside ---------------------------------------------------------------------
    // AppRegistry reads its wrapper provider every time an app starts, so installing ours works whether Discord has
    // registered its root yet or not, and needs no change to the app's own registration.
    function getBoundary() {
        if (boundary !== undefined) return boundary;
        if (!React || typeof React.Component !== "function") return (boundary = null);
        class KorgBoundary extends React.Component {
            constructor(props) { super(props); this.state = { failed: false }; }
            static getDerivedStateFromError() { return { failed: true }; }
            componentDidCatch(error) {
                hostState.overlayError = String(error && error.message || error).slice(0, 200);
                K.reportError("Korg overlay render error", error);
                report();
                tellControls("failed");
            }
            render() { return this.state.failed ? this.props.fallback || null : this.props.children; }
        }
        return (boundary = KorgBoundary);
    }
    // High enough to clear Discord's tab bar and message box: lower down, the control covers the tab that leads to settings.
    const CONTROL_BOTTOM = 150;
    function Overlay() {
        const render = useState();
        subscribeRender(render);
        React.useEffect(() => { if (!hostState.mounted) { hostState.mounted = true; report(); }
            tellControls("ready");
            return () => tellControls("gone");
        }, []);
        hostState.renders += 1;
        if (hostState.phase !== "rendered") { hostState.phase = "rendered"; report(); hostReady(); }
        return React.createElement(Native.View, { pointerEvents: "box-none", style: { position: "absolute", top: 0, right: 12, bottom: CONTROL_BOTTOM, alignItems: "flex-end", justifyContent: "flex-end" } },
            React.createElement(Button, { title: "K", onPress: open, style: { width: 44, paddingHorizontal: 0 } }),
            React.createElement(Settings));
    }
    // The wrapper's own View sits outside the error boundary, so a type React cannot render would take the app down.
    function rootView() {
        try {
            const type = Native.View;
            if (typeof type === "function" || (typeof type === "string" && type)) return type;
            return isObject(type) && type.$$typeof !== undefined && type.$$typeof !== null ? type : undefined;
        } catch { return undefined; }
    }
    function KorgWrapper(given) {
        // To name components in an error's stack, React calls them with no props at all. That is not a render, and must
        // not be reported as a Korg failure on top of the real one.
        if (!given) return null;
        const props = given;
        if (!React || !Native) resolveHost();
        // Without React there is nothing to draw with: show the app untouched rather than a blank screen.
        if (!React || !Native || !K.plugins || !K.themes) return props.children === undefined ? null : props.children;
        const View = rootView();
        if (!View) {
            hostState.overlayError = "react-native's View is not a component";
            report();
            return props.children === undefined ? null : props.children;
        }
        // renderApplication calls this wrapper with initialProps and children. Keep the original root intact; any
        // exception while rendering the optional Korg UI is contained so Discord still gets its normal screen.
        try {
            const Guard = getBoundary();
            const controls = React.createElement(Overlay, null);
            return React.createElement(View, { style: { flex: 1 } }, props.children,
                Guard ? React.createElement(Guard, null, controls) : controls);
        } catch (error) {
            hostState.overlayError = String(error && error.message || error).slice(0, 200);
            K.reportError("Korg wrapper render error", error);
            report();
            return props.children === undefined ? null : props.children;
        }
    }
    function wrapperProvider() {
        hostState.rootWrapped = true;
        if (hostState.phase !== "rendered") hostState.phase = "wrapped";
        report();
        return KorgWrapper;
    }
    wrapperProvider.__korg = true;
    // If something else installs its own wrapper later, run both rather than losing one.
    function combine(theirs) {
        function combined(params) {
            const Inner = theirs(params);
            if (!Inner || !React) return Inner || KorgWrapper;
            return function Combined(props) {
                try { return React.createElement(KorgWrapper, { initialProps: props.initialProps }, React.createElement(Inner, props)); }
                catch (error) {
                    hostState.overlayError = String(error && error.message || error).slice(0, 200);
                    K.reportError("Korg combined wrapper error", error);
                    report();
                    return React.createElement(Inner, props);
                }
            };
        }
        combined.__korg = true;
        return combined;
    }
    function remember(list, name) {
        const text = String(name);
        if (list.includes(text) || list.length >= 8) return;
        list.push(text);
        report();
    }
    function installProvider() {
        if (providerInstalled || !registry || !K.patcher) return providerInstalled;
        try {
            const scope = patchScope || (patchScope = K.patcher.createScope("korg-runtime-ui"));
            // Observers only: they record which apps register and run, and never change the call.
            scope.before("registerComponent", registry, args => { remember(hostState.registered, args[0]); });
            scope.before("runApplication", registry, args => { remember(hostState.ran, args[0]); hostReady(); });
            scope.before("setWrapperComponentProvider", registry, args => {
                const next = args[0];
                if (typeof next !== "function" || next.__korg) return;
                hostState.composed = true;
                args[0] = combine(next);
            });
            registry.setWrapperComponentProvider(wrapperProvider);
            providerInstalled = true;
            try { if (typeof registry.getAppKeys === "function") for (const key of registry.getAppKeys()) remember(hostState.registered, key); } catch { /* Optional detail. */ }
            Object.assign(hostState, { attached: true, phase: hostState.phase === "waiting" ? "captured" : hostState.phase });
            update({ plugins: K.plugins ? K.plugins.list() : [], theme: K.themes ? K.themes.current() : "graphite" });
        } catch (error) {
            K.log.warn("Korg UI host attachment failed", error);
            note(`Host attachment failed: ${String(error && error.message || error)}`);
        }
        return providerInstalled;
    }
    // Brings the explanation and the diagnostics up to date after anything was found.
    function progress() {
        if (registry && !providerInstalled) installProvider();
        const missing = [];
        if (!React) missing.push("React");
        if (!Native) missing.push("react-native");
        if (!registry) missing.push("AppRegistry");
        if (hostState.reason && hostState.reason.indexOf("Host attachment failed") === 0) { report(); return providerInstalled; }
        const reason = missing.length ? `Waiting for host modules: ${missing.join(", ")} not found yet` : null;
        if (hostState.reason !== reason) { hostState.reason = reason; }
        report();
        return providerInstalled;
    }
    // The app is starting (or has started), so saved plugins and appearance can load without racing the host's modules.
    function hostReady() {
        if (preferencesRequested || !K.plugins || !K.themes) return;
        preferencesRequested = true;
        if (K.recovery) K.recovery.appStarted();
        backendWasAvailable = Boolean(K.storage && K.storage.status === "persistent");
        retry().catch(() => {});
    }
    function retry() {
        if (loading) return loading;
        retrying = true;
        let retryPromise;
        retryPromise = Promise.all([
            Promise.resolve().then(() => K.plugins.retry ? K.plugins.retry() : K.plugins.initialize()),
            Promise.resolve().then(() => K.themes.retry ? K.themes.retry() : K.themes.initialize()),
        ].map(promise => promise.then(value => ({ value }), error => ({ error })))).then(results => {
            update({ plugins: K.plugins.list(), theme: K.themes.current() });
            const failed = results.find(result => result.error);
            if (failed) throw failed.error;
            return results;
        }).finally(() => { retrying = false; if (loading === retryPromise) loading = null; if (React && Native && !subscribers.size) update({}); });
        loading = retryPromise;
        loading.catch(error => { update({ notice: String(error && error.message || error) }); });
        return loading;
    }
    function onCapture(value) {
        if (capturing) return;
        capturing = true;
        try { considerSettings(value); if (!React || !Native || !registry) { const known = [React, Native, registry].filter(Boolean).length; considerExports(value); if ([React, Native, registry].filter(Boolean).length !== known) progress(); } }
        catch (error) { K.log.warn("Korg could not inspect a module", error); }
        finally { capturing = false; }
        if (React && Native && registry) { /* nothing more to look for */ } else startHeartbeat();
        if (!preferencesRequested) return;
        const available = !retrying && K.storage && K.storage.status === "persistent";
        if (available && !backendWasAvailable && K.plugins && K.themes) {
            backendWasAvailable = true;
            // A backend can arrive while the first read is already failing.
            if (loading) loading.then(() => {}, () => { retry(); });
            else retry();
        } else if (!available) backendWasAvailable = false;
    }
    // A slow safety net: some of this only happens after the host has finished loading, and nothing else would run then.
    function startHeartbeat() {
        if (heartbeatPending || typeof globalThis.setTimeout !== "function") return;
        if (hostState.mounted || heartbeatTicks >= 150) return;
        heartbeatPending = true;
        const timer = globalThis.setTimeout(tick, heartbeatTicks < 20 ? 1000 : 5000);
        if (timer && typeof timer.unref === "function") timer.unref();
    }
    function tick() {
        heartbeatPending = false;
        heartbeatTicks += 1;
        try {
            if (!React || !Native || !registry) resolveHost(); else progress();
            if (heartbeatTicks >= 5) hostReady();
        } catch (error) { K.log.warn("Korg UI heartbeat failed", error); }
        startHeartbeat();
    }
    function initialize() {
        // Subscribe and watch before touching persistence or yielding to a promise.
        watchRegistryGlobal();
        if (!listening && K.metro && typeof K.metro.subscribe === "function") {
            listening = true;
            K.metro.subscribe(onCapture);
        }
        if (!subscriptions && K.plugins && K.themes) {
            subscriptions = true;
            K.plugins.subscribe(plugins => update({ plugins }));
            if (K.discordThemes) K.discordThemes.subscribe(() => update({}));
            if (K.looks) K.looks.subscribe(() => update({}));
            if (K.builtins) K.builtins.subscribe(() => update({}));
            if (K.devtools) K.devtools.subscribe(() => { if (state.toolsOpen) update({}); });
            if (typeof K.themes.subscribe === "function") K.themes.subscribe((palette, theme) => notifyTheme(palette, theme));
        }
        // At boot this finds nothing and costs nothing; when called later it looks for anything still missing.
        if (!React || !Native || !registry) resolveHost(); else progress();
        startHeartbeat();
        return hostState;
    }
    K.ui = Object.assign(K.ui || {}, { status, describe, initialize, retry, openSettings: open,
        components: Object.assign(K.ui && K.ui.components || {}, { Text, Button }),
        showToast: message => {
            if (!Native) resolveHost();
            if (Native && Native.Alert && typeof Native.Alert.alert === "function") Native.Alert.alert("Korg", String(message));
            else update({ notice: String(message) });
        } });
})(globalThis.__KORG_INTERNAL__);
