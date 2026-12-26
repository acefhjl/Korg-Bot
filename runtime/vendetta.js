(function (K) {
    "use strict";
    // The API Vendetta plugins are written against, which Bunny, Revenge and Kettu kept. Its shape and lookup rules follow
    // those projects (BSD 3-Clause, see THIRD-PARTY-NOTICES.md); it runs on Korg's own module, patch and storage layers.

    const isObject = value => value !== null && (typeof value === "object" || typeof value === "function");
    const ABSENT = "__korg_absent__";
    const nativeStorage = () => {
        const bridge = globalThis.__KORG_NATIVE__;
        return bridge && typeof bridge.storage === "function" ? bridge.storage : null;
    };
    function memo(make) {
        let value;
        return () => value === undefined ? value = make() : value;
    }
    function getters(target, table) {
        // Each getter comes from a function call: Hermes shares one binding across loop iterations.
        Object.keys(table).forEach(name => Object.defineProperty(target, name, { configurable: true, enumerable: true, get: table[name], set(value) { Object.defineProperty(target, name, { value, configurable: true, enumerable: true, writable: true }); } }));
        return target;
    }

    // ---- Finding Discord's modules ------------------------------------------------------------------------------------
    // Objects that claim every property (native modules, message proxies) would match any lookup.
    function searchable(value) {
        if (!isObject(value) || value === globalThis) return false;
        try { return !(ABSENT in value) && value[ABSENT] === undefined; } catch { return false; }
    }
    function match(exports, filter, raw) {
        if (!searchable(exports)) return undefined;
        let inner;
        try { inner = exports.default; } catch { inner = undefined; }
        try { if (inner && exports.__esModule && searchable(inner) && filter(inner)) return { value: raw ? exports : inner }; } catch { /* Not this one. */ }
        if (raw) return undefined;
        try { if (filter(exports)) return { value: exports }; } catch { /* Not this one. */ }
        return undefined;
    }

    // Where earlier lookups ended, kept per Discord bundle so later launches load one module instead of thousands.
    const HINTS_KEY = "korg.search:hints";
    const CRAWL_KEY = "korg.search:crawling";
    let hints;
    let saving = false;
    let crawlAllowed = true;
    let crawled = false;
    function loadHints() {
        const bundle = K.metro.bundleId();
        if (hints && hints.bundle === bundle) return hints.found;
        hints = { bundle, found: {} };
        const store = nativeStorage();
        if (!store) return hints.found;
        try {
            if (store("get", CRAWL_KEY)) {
                // The app died while Korg was loading modules. Do not walk into the same one again.
                crawlAllowed = false;
                K.reportError("Module search", new Error("The last full module search ended the app, so searches are limited to loaded modules"));
            }
            const saved = JSON.parse(store("get", HINTS_KEY) || "null");
            if (saved && saved.bundle === bundle && isObject(saved.found)) hints.found = saved.found;
        } catch { /* Start without hints. */ }
        return hints.found;
    }
    function saveHints() {
        const store = nativeStorage();
        if (!store || saving || typeof setTimeout !== "function") return;
        saving = true;
        setTimeout(() => { saving = false; try { store("set", HINTS_KEY, JSON.stringify(hints)); } catch { /* Only a cache. */ } }, 1500);
    }
    // Loads everything not loaded yet, handing over each module, until `visit` returns true.
    function crawl(visit) {
        loadHints();
        if (crawled || !crawlAllowed) return;
        const store = nativeStorage();
        // Reading a lazy export can load a module too, so errors stay quiet for the whole walk.
        K.quiet = (K.quiet || 0) + 1;
        try {
            if (store) store("set", CRAWL_KEY, "1");
            for (const [id, entry] of K.metro.table) {
                if (entry.done || entry.bad) continue;
                const exports = K.metro.load(id);
                if (entry.done && visit(id, exports)) return;
            }
            crawled = true;
        } finally {
            K.quiet -= 1;
            if (store) store("remove", CRAWL_KEY, "");
        }
    }
    function quietly(callback) {
        K.quiet = (K.quiet || 0) + 1;
        try { return callback(); } finally { K.quiet -= 1; }
    }
    function find(filter, { key, raw = false } = {}) {
        if (typeof filter !== "function") throw new TypeError("find needs a filter function");
        return quietly(() => {
            const found = loadHints();
            if (key && found[key] !== undefined) {
                const hit = match(K.metro.load(found[key]), filter, raw);
                if (hit) return hit.value;
            }
            let result;
            const test = (id, exports) => {
                result = match(exports, filter, raw);
                if (result && key && found[key] !== id) { found[key] = id; saveHints(); }
                return Boolean(result);
            };
            for (const [id, entry] of K.metro.table) if (entry.done && test(id, entry.exports)) return result.value;
            crawl(test);
            // A module can arrive while another one loads, as something that one needs, and is then not handed over itself.
            if (!result) for (const [id, entry] of K.metro.table) if (entry.done && test(id, entry.exports)) break;
            return result && result.value;
        });
    }
    function findAll(filter, { raw = false } = {}) {
        return quietly(() => {
            crawl(() => false);
            const results = [];
            for (const entry of K.metro.table.values()) {
                const hit = entry.done && match(entry.exports, filter, raw);
                if (hit) results.push(hit.value);
            }
            return results;
        });
    }
    function byPath(path, exportDefault) {
        return quietly(() => {
            const key = `path:${path}`;
            const found = loadHints();
            if (!K.metro.paths.has(path) && found[key] !== undefined) K.metro.load(found[key]);
            if (!K.metro.paths.has(path)) crawl(() => K.metro.paths.has(path));
            const id = K.metro.paths.get(path);
            if (id === undefined) return undefined;
            if (found[key] !== id) { found[key] = id; saveHints(); }
            const exports = K.metro.load(id);
            return exportDefault ? exports && exports.default : exports;
        });
    }
    const filters = {
        props: props => value => props.every(name => value[name]),
        name: name => value => value.name === name,
        displayName: name => value => value.displayName === name,
        typeName: name => value => Boolean(value.type) && value.type.name === name,
        storeName: name => value => typeof value.getName === "function" && value.getName.length === 0 && value.getName() === name,
    };
    const findByProps = (...props) => find(filters.props(props), { key: `props:${props.join()}` });
    // Discord split modules that plugins know as one. A gathered module reads each name from where it lives now, and
    // `homes` remembers that place, so patching the gathered module patches the real one.
    const homes = new WeakMap();
    function gather(owners, names = {}, base = null) {
        const module = Object.create(base);
        getters(module, Object.fromEntries(Object.keys(owners).map(name => [name, () => { const owner = owners[name](); return owner ? owner[names[name] || name] : undefined; }])));
        homes.set(module, name => {
            const owner = owners[name] ? owners[name]() : base;
            return owner ? [names[name] || name, owner] : null;
        });
        return module;
    }
    const DESIGN_PARTS = ["TableRow", "TableRowGroup", "TableRowIcon", "TableRowArrow", "TableRowGroupTitle", "TableRowTrailingText", "TableSwitchRow", "TableCheckboxRow", "TableRadioGroup", "TableRadioRow",
        "Stack", "Card", "SegmentedControl", "SegmentedControlPages", "useSegmentedControlState", "RowButton", "IconButton", "FloatingActionButton", "ContextMenu", "ActionSheet", "TextField", "TextArea", "Slider", "PressableScale", "BottomSheetScrollView"];
    // One object for each module a design part was found in, so asking twice gives the same answer.
    const designs = new Map();
    function designParts(found) {
        if (designs.has(found)) return designs.get(found);
        const module = gather(Object.fromEntries(DESIGN_PARTS.filter(name => !found || !found[name]).map(name => [name, () => findByProps(name)])), {}, found || null);
        Object.defineProperty(module, "TableRowIcon", { configurable: true, enumerable: true, get: rowIcon });
        designs.set(found, module);
        return module;
    }
    // Discord's row icon fails on a color variant it no longer has, such as "blurple".
    const ICON_VARIANTS = ["default", "translucent", "secondary", "danger", "playstation", "xbox", "statusOffline", "statusDND", "statusIdle", "statusOnline"];
    const rowIcon = memo(() => {
        const module = findByProps("TableRowIcon");
        if (!module) return undefined;
        return function TableRowIcon(props) { return element(module.TableRowIcon, ICON_VARIANTS.includes(props.variant) ? props : { ...props, variant: "default" }); };
    });
    // Several names that no longer share a module are gathered, but only when every one of them still exists.
    function together(props) {
        const owner = name => name === "openURL" ? url() : findByProps(name);
        if (!props.every(owner)) return undefined;
        return gather(Object.fromEntries(props.map(name => [name, () => owner(name)])));
    }
    // Names that moved since a plugin was written, answered with what replaced them.
    function findForPlugin(...props) {
        if (props.includes("meta") && (props.includes("colors") || props.includes("SemanticColor"))) resolver();
        if (props.includes("openURL") && props.includes("openDeeplink")) return url();
        const found = findByProps(...props);
        if (props.some(name => DESIGN_PARTS.includes(name)) && !props.includes("ActionSheetTitleHeader")) return designParts(found);
        if (props.length === 1 && props[0] === "getRenderCloseButton" && !found) return gather({ getRenderCloseButton: () => findByProps("getHeaderCloseButton") }, { getRenderCloseButton: "getHeaderCloseButton" });
        if (!found && props.length > 1 && !props.includes("ActionSheetTitleHeader")) return together(props);
        if (found || !props.includes("ActionSheetTitleHeader")) return found;
        const sheet = findByProps("ActionSheetRow", "BottomSheetTitleHeader");
        return sheet && { ...Object.fromEntries(props.map(name => [name, sheet[name]])), ActionSheet: sheet.ActionSheet, ActionSheetRow: sheet.ActionSheetRow, ActionSheetTitleHeader: sheet.BottomSheetTitleHeader,
            ActionSheetCloseButton: sheet.ActionSheetCloseButton, ActionSheetContentContainer: ({ children }) => element(reactNative().View, null, children) };
    }
    function named(kind) {
        return {
            one(name, defaultExport = true) {
                const found = find(filters[kind](name), { key: `${kind}:${name}:${defaultExport}`, raw: !defaultExport });
                if (found || !defaultExport || kind !== "name") return found;
                // It used to be a module's only export and is now one of several.
                const module = findByProps(name);
                return module ? module[name] : undefined;
            },
            all: (name, defaultExport = true) => findAll(filters[kind](name), { raw: !defaultExport }),
        };
    }
    const byName = named("name");
    const byDisplayName = named("displayName");
    const byTypeName = named("typeName");
    const findByStoreName = name => find(filters.storeName(name), { key: `store:${name}` });

    const react = () => (K.ui && K.ui.modules && K.ui.modules.react) || K.metro.common.React;
    const reactNative = () => (K.ui && K.ui.modules && K.ui.modules["react-native"]) || K.metro.common.ReactNative;
    const lookup = (...props) => memo(() => findByProps(...props));
    const url = memo(() => {
        const openURL = link => reactNative().Linking.openURL(link);
        const nothing = () => {};
        return { openURL, openDeeplink: openURL, handleSupportedURL: openURL, isDiscordConnectOauth2Deeplink: () => false, showLongPressUrlActionSheet: nothing,
            handleMessageLinking: (...args) => { const handle = byPath("modules/links/native/handleContentLinking.tsx", true); return handle && handle(...args); } };
    });
    const toastActions = memo(() => byPath("modules/toast/native/ToastActionCreators.tsx", true));
    const common = getters({}, {
        constants: lookup("Fonts", "Permissions"), channels: lookup("getVoiceChannelId"), i18n: lookup("Messages"), url, toasts: toastActions,
        stylesheet: () => ({ createThemedStyleSheet }), clipboard: lookup("setString", "getString", "hasString"), assets: lookup("registerAsset"),
        invites: lookup("acceptInviteAndTransitionToInviteChannel"), commands: lookup("getBuiltInCommands"), navigation: lookup("pushLazy"),
        navigationStack: lookup("createStackNavigator"), NavigationNative: lookup("NavigationContainer"), Flux: lookup("connectStores"),
        FluxDispatcher: lookup("_interceptors"), FluxUtils: lookup("useStateFromStores"), React: react, ReactNative: reactNative,
        moment: lookup("isMoment"), chroma: lookup("brewer", "valid"), lodash: lookup("forEachRight"), util: lookup("inspect", "isRegExp"),
    });

    // ---- Colors and styles --------------------------------------------------------------------------------------------
    const tokens = memo(() => findByProps("SemanticColor"));
    // Names Discord dropped and the closest one it has now. Plugins read them from Discord's own table, so they go in there.
    const OLD_COLORS = {
        TEXT_NORMAL: "TEXT_DEFAULT", TEXT_DANGER: "TEXT_FEEDBACK_CRITICAL", TEXT_POSITIVE: "TEXT_FEEDBACK_POSITIVE", TEXT_WARNING: "TEXT_FEEDBACK_WARNING", HEADER_PRIMARY: "TEXT_STRONG", HEADER_SECONDARY: "TEXT_SUBTLE",
        INTERACTIVE_NORMAL: "INTERACTIVE_ICON_DEFAULT", INTERACTIVE_HOVER: "INTERACTIVE_ICON_HOVER", INTERACTIVE_ACTIVE: "INTERACTIVE_ICON_ACTIVE",
        BACKGROUND_PRIMARY: "BACKGROUND_BASE_LOWER", BACKGROUND_SECONDARY: "BACKGROUND_BASE_LOW", BACKGROUND_SECONDARY_ALT: "BACKGROUND_BASE_LOWEST", BACKGROUND_TERTIARY: "BACKGROUND_BASE_LOWEST", BACKGROUND_FLOATING: "BACKGROUND_SURFACE_HIGH",
        BACKGROUND_MOBILE_PRIMARY: "BACKGROUND_BASE_LOWER", BACKGROUND_MOBILE_SECONDARY: "BACKGROUND_BASE_LOW", BACKGROUND_MODIFIER_ACCENT: "BORDER_SUBTLE", BACKGROUND_MODIFIER_HOVER: "BACKGROUND_MOD_SUBTLE",
        BACKGROUND_MODIFIER_ACTIVE: "BACKGROUND_MOD_NORMAL", BACKGROUND_MODIFIER_SELECTED: "BACKGROUND_MOD_STRONG", BG_BASE_PRIMARY: "BACKGROUND_BASE_LOWER", BG_BASE_SECONDARY: "BACKGROUND_BASE_LOW", BG_BASE_TERTIARY: "BACKGROUND_BASE_LOWEST",
        BG_MOD_FAINT: "BACKGROUND_MOD_MUTED", BG_MOD_SUBTLE: "BACKGROUND_MOD_SUBTLE", BG_MOD_STRONG: "BACKGROUND_MOD_STRONG", BG_SURFACE_OVERLAY: "BACKGROUND_SURFACE_HIGH", BG_SURFACE_RAISED: "BACKGROUND_SURFACE_HIGHEST",
        CARD_PRIMARY_BG: "CARD_BACKGROUND_DEFAULT", DEPRECATED_CARD_BG: "CARD_BACKGROUND_DEFAULT", DEPRECATED_QUICKSWITCHER_INPUT_BACKGROUND: "INPUT_BACKGROUND_DEFAULT", INPUT_BACKGROUND: "INPUT_BACKGROUND_DEFAULT",
        INPUT_PLACEHOLDER_TEXT: "INPUT_PLACEHOLDER_TEXT_DEFAULT", CHANNELTEXTAREA_BACKGROUND: "INPUT_BACKGROUND_DEFAULT", REDESIGN_BUTTON_PRIMARY_BACKGROUND: "INTERACTIVE_ACCENT_BACKGROUND_DEFAULT", ANDROID_RIPPLE: "MOBILE_ANDROID_BUTTON_BACKGROUND_RIPPLE",
    };
    let namesAdded = false;
    function addOldColors(colors) {
        if (namesAdded || !colors) return;
        namesAdded = true;
        for (const name of Object.keys(OLD_COLORS)) {
            if (colors[name] || !colors[OLD_COLORS[name]]) continue;
            // Hidden, so that code listing every color still sees Discord's own.
            try { Object.defineProperty(colors, name, { value: colors[OLD_COLORS[name]], configurable: true, writable: true, enumerable: false }); } catch { return; }
        }
    }
    function resolver() {
        const module = tokens();
        if (!module || !module.default) return undefined;
        addOldColors(module.default.colors);
        // Discord renamed `meta` to `internal`; plugins still ask for `meta`.
        // They also resolve colors that no longer exist, which Discord's own function throws on.
        if (!module.default.meta) {
            const internal = module.default.internal;
            module.default.meta = { ...internal, resolveSemanticColor: (theme, color) => color === undefined ? "#B5BAC1" : internal.resolveSemanticColor(theme, color) };
        }
        return module.default.meta;
    }
    function createThemedStyleSheet(sheet) {
        const flatten = reactNative().StyleSheet.flatten;
        for (const key of Object.keys(sheet)) {
            sheet[key] = new Proxy(flatten(sheet[key]), {
                get(target, name, receiver) {
                    const value = Reflect.get(target, name, receiver);
                    const colors = resolver();
                    return isObject(value) && colors && colors.isSemanticColor(value) ? colors.resolveSemanticColor(findByStoreName("ThemeStore").theme, value) : value;
                },
            });
        }
        return sheet;
    }

    // ---- Images -------------------------------------------------------------------------------------------------------
    const assetRegistry = memo(() => findByProps("registerAsset"));
    const assetNames = new Map();
    let assetsIndexed = false;
    function assetById(id) {
        const asset = assetRegistry() && assetRegistry().getAssetByID(id);
        return asset ? Object.assign(asset, { id }) : undefined;
    }
    // Registry ids count up from 1, so the registry can be read end to end once every image module has been loaded.
    function* allAssets() {
        for (let id = 1; ; id++) {
            const asset = assetById(id);
            if (!asset) return;
            yield asset;
        }
    }
    function assetByName(name) {
        const known = () => {
            if (assetNames.has(name)) return assetNames.get(name);
            for (const asset of allAssets()) if (!assetNames.has(asset.name)) assetNames.set(asset.name, asset);
            return assetNames.get(name);
        };
        const found = known();
        if (found || assetsIndexed) return found;
        assetsIndexed = true;
        quietly(() => crawl(() => false));
        return known();
    }
    function findAsset(filter) {
        if (typeof filter === "number") return assetById(filter);
        if (typeof filter === "string") return assetByName(filter);
        quietly(() => crawl(() => false));
        for (const asset of allAssets()) if (filter(asset)) return asset;
        return undefined;
    }
    const assets = {
        all: new Proxy({}, {
            get: (_target, name) => typeof name === "string" ? assetByName(name) : undefined,
            has: (_target, name) => typeof name === "string" && Boolean(assetByName(name)),
            ownKeys: () => { quietly(() => crawl(() => false)); return Array.from(new Set(Array.from(allAssets(), asset => asset.name))); },
            getOwnPropertyDescriptor: (_target, name) => { const asset = typeof name === "string" ? assetByName(name) : undefined; return asset && { configurable: true, enumerable: true, value: asset }; },
        }),
        find: findAsset, getAssetByName: assetByName, getAssetByID: assetById,
        getAssetIDByName: name => { const asset = assetByName(name); return asset && asset.id; },
    };

    // ---- Plugin storage -----------------------------------------------------------------------------------------------
    const EMITTER = Symbol.for("vendetta.storage.emitter");
    const ACCESSOR = Symbol.for("vendetta.storage.accessor");
    function createEmitter() {
        const listeners = { GET: new Set(), SET: new Set(), DEL: new Set() };
        return {
            listeners,
            on(event, listener) { listeners[event].add(listener); },
            off(event, listener) { listeners[event].delete(listener); },
            once(event, listener) { const once = (name, data) => { listeners[event].delete(once); listener(name, data); }; listeners[event].add(once); },
            emit(event, data) { for (const listener of Array.from(listeners[event])) listener(event, data); },
        };
    }
    function createProxy(target = {}) {
        const emitter = createEmitter();
        const wrappers = new WeakMap();
        const targets = new WeakMap();
        function wrap(object, path) {
            if (targets.has(object)) return object;
            // One per place, because an object that moved must report where it is now.
            const place = JSON.stringify(path);
            const known = wrappers.get(object) || new Map();
            if (known.has(place)) return known.get(place);
            const proxy = new Proxy(object, {
                get(source, name) {
                    if (name === EMITTER) return emitter;
                    const value = source[name];
                    if (value === undefined || value === null) return value;
                    if (typeof name === "string") emitter.emit("GET", { path: [...path, name], value });
                    return typeof value === "object" ? wrap(value, [...path, name]) : value;
                },
                set(source, name, value) {
                    // Store the plain object, so saving never has to read through proxies.
                    source[name] = isObject(value) && targets.has(value) ? targets.get(value) : value;
                    emitter.emit("SET", { path: [...path, name], value: source[name] });
                    return true;
                },
                deleteProperty(source, name) {
                    const value = source[name];
                    const removed = delete source[name];
                    if (removed) emitter.emit("DEL", { path: [...path, name], value: isObject(value) && wrappers.has(value) ? wrap(value, [...path, name]) : value });
                    return removed;
                },
            });
            known.set(place, proxy);
            wrappers.set(object, known);
            targets.set(proxy, object);
            return proxy;
        }
        return { proxy: wrap(target, []), emitter };
    }
    async function createStorage(backend) {
        const loaded = await backend.get();
        const target = isObject(loaded) ? loaded : {};
        const { proxy, emitter } = createProxy(target);
        let queued = false;
        let writes = Promise.resolve();
        const save = () => {
            // One write for a burst of changes made in the same turn.
            if (queued) return;
            queued = true;
            Promise.resolve().then(() => {
                queued = false;
                // Each write waits for the one before, so an older copy never ends up on top.
                const copy = JSON.parse(JSON.stringify(target));
                writes = writes.then(() => backend.set(copy)).catch(error => K.reportError("Plugin storage could not be saved", error));
            }).catch(error => K.reportError("Plugin storage could not be saved", error));
        };
        emitter.on("SET", save);
        emitter.on("DEL", save);
        return proxy;
    }
    function wrapSync(store) {
        let ready;
        let failure;
        const early = {};
        const waiting = [];
        Promise.resolve(store).then(value => {
            // What the plugin wrote before its saved settings arrived counts as newer.
            for (const name of Object.keys(early)) value[name] = early[name];
            ready = value;
            waiting.splice(0).forEach(([resolve]) => resolve());
        }, error => {
            failure = error;
            K.reportError("Plugin storage could not be loaded", error);
            waiting.splice(0).forEach(([, reject]) => reject(error));
        });
        const handler = {};
        for (const name of ["set", "has", "deleteProperty", "ownKeys", "getOwnPropertyDescriptor", "defineProperty"]) handler[name] = forward(name);
        function forward(name) { return (target, ...args) => Reflect[name](ready || target, ...args.slice(0, name === "set" ? 2 : args.length)); }
        handler.get = (target, name) => name === ACCESSOR ? (resolve, reject = () => {}) => { if (ready) resolve(); else if (failure) reject(failure); else waiting.push([resolve, reject]); } : Reflect.get(ready || target, name);
        return new Proxy(early, handler);
    }
    const awaitStorage = (...stores) => Promise.all(stores.map(store => new Promise((resolve, reject) => store[ACCESSOR](resolve, reject))));
    function useProxy(storage) {
        const emitter = storage && storage[EMITTER];
        if (!emitter) throw new Error("useProxy needs a storage object");
        const React = react();
        const [, update] = React.useReducer(count => count + 1, 0);
        React.useEffect(() => {
            const listener = (event, data) => { if (event !== "DEL" || data.value !== storage) update(); };
            emitter.on("SET", listener);
            emitter.on("DEL", listener);
            return () => { emitter.off("SET", listener); emitter.off("DEL", listener); };
        }, []);
        return storage;
    }
    function namedBackend(scope, key, fallback = {}) {
        const disk = K.storage.createScope(scope).AsyncStorage;
        return {
            async get() { const text = await disk.getItem(key); return text === null || text === undefined ? JSON.parse(JSON.stringify(fallback)) : JSON.parse(text); },
            async set(value) { await disk.setItem(key, JSON.stringify(value)); },
        };
    }

    // ---- Helpers plugins expect ---------------------------------------------------------------------------------------
    function findInTree(tree, filter, { walkable = [], ignore = [], maxDepth = 100 } = {}) {
        const seen = new Set();
        function visit(node, depth) {
            if (!isObject(node) || depth > maxDepth || seen.has(node)) return undefined;
            seen.add(node);
            try { if (filter(node)) return node; } catch { /* Not this one. */ }
            const list = Array.isArray(node);
            for (const key of Object.keys(node)) {
                if (!list && ((walkable.length && !walkable.includes(key)) || ignore.includes(key))) continue;
                let child;
                try { child = node[key]; } catch { continue; }
                const found = child !== null && typeof child === "object" ? visit(child, depth + 1) : undefined;
                if (found) return found;
            }
            return undefined;
        }
        return visit(tree, 0);
    }
    const findInReactTree = (tree, filter) => findInTree(tree, filter, { walkable: ["props", "children", "child", "sibling"] });
    async function safeFetch(input, options, timeout) {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timer = controller && setTimeout(() => controller.abort(), timeout || 10000);
        try {
            const response = await fetch(input, { ...(controller ? { signal: controller.signal } : {}), ...options });
            if (!response.ok) throw new Error(`Request failed (HTTP ${response.status})`);
            return response;
        } finally { if (timer) clearTimeout(timer); }
    }
    let toastCount = 0;
    function showToast(content, asset) {
        const actions = toastActions();
        if (actions && typeof actions.open === "function") actions.open({ key: `korg-toast-${Date.now()}-${toastCount++}`, content: String(content), source: asset, icon: asset });
        else K.log.info("Toast", content);
    }

    // ---- Alerts and components ----------------------------------------------------------------------------------------
    const legacyAlerts = lookup("openLazy", "close", "show");
    const alertModule = lookup("openAlert", "dismissAlert");
    const forms = lookup("Form", "FormSection");
    function showConfirmationAlert(options) {
        const { content, ...rest } = options;
        return legacyAlerts().show({ isDismissable: true, ...rest, body: content });
    }
    const showCustomAlert = (component, props) => legacyAlerts().openLazy({ importer: async () => () => react().createElement(component, props) });
    let alertCount = 0;
    function showInputAlert(options) {
        const React = react();
        const key = `korg-input-${alertCount++}`;
        const parts = findByProps("AlertModal", "AlertActionButton");
        const fields = forms();
        function InputAlert() {
            const [value, setValue] = React.useState(options.initialValue || "");
            const [error, setError] = React.useState("");
            const confirm = () => Promise.resolve().then(() => options.onConfirm(value)).then(() => alertModule().dismissAlert(key), failure => setError(String(failure && failure.message || failure)));
            return React.createElement(parts.AlertModal, {
                title: options.title, content: error,
                extraContent: React.createElement(fields.FormInput, { value, placeholder: options.placeholder, secureTextEntry: options.secureTextEntry, autoFocus: true, onSubmitEditing: confirm,
                    onChange: next => { setValue(typeof next === "string" ? next : next.text); setError(""); } }),
                actions: React.createElement(React.Fragment, null,
                    React.createElement(parts.AlertActionButton, { text: options.confirmText || "OK", variant: options.confirmColor === "red" ? "destructive" : "primary", onPress: confirm }),
                    React.createElement(parts.AlertActionButton, { text: options.cancelText || "Cancel", variant: "secondary", onPress: () => alertModule().dismissAlert(key) })),
            });
        }
        return alertModule().openAlert(key, React.createElement(InputAlert));
    }
    const element = (type, props, ...children) => react().createElement(type, props, ...children);
    const themeColor = name => { const module = tokens(); return module && module.default.colors[name]; };
    const boundary = memo(() => {
        const React = react();
        return class ErrorBoundary extends React.Component {
            constructor(props) { super(props); this.state = { error: null }; }
            static getDerivedStateFromError(error) { return { error }; }
            componentDidCatch(error) { K.reportError("A plugin's screen failed to draw", error); }
            render() {
                if (!this.state.error) return this.props.children;
                const { View, Text } = reactNative();
                return element(View, { style: { padding: 16 } },
                    element(Text, { style: { color: "#F2555A", fontSize: 16 } }, "This part of the plugin couldn't be shown."),
                    element(Text, { style: { color: "#A0A0A8", fontSize: 13, marginTop: 6 } }, String(this.state.error && this.state.error.message || this.state.error)));
            }
        };
    });
    function Codeblock({ selectable, style, children }) {
        const { Text, TextInput } = reactNative();
        const look = [{ fontFamily: "Menlo", fontSize: 12, padding: 10, borderRadius: 12, color: themeColor("TEXT_DEFAULT") || "#FFFFFF", backgroundColor: themeColor("CARD_BACKGROUND_DEFAULT") || "#2E2E33" }, style];
        return selectable ? element(TextInput, { editable: false, multiline: true, style: look, value: String(children) }) : element(Text, { style: look }, children);
    }
    function Search({ onChangeText, placeholder, style }) {
        const { TextInput } = reactNative();
        const [value, setValue] = react().useState("");
        return element(TextInput, { value, placeholder: placeholder || "Search", placeholderTextColor: "#A0A0A8", autoCapitalize: "none", autoCorrect: false, clearButtonMode: "while-editing",
            onChangeText: text => { setValue(text); if (onChangeText) onChangeText(text); }, style: [{ color: "#FFFFFF", backgroundColor: "#2E2E33", borderRadius: 12, padding: 12, fontSize: 16 }, style] });
    }
    function Summary({ label, icon, noPadding, children }) {
        const [open, setOpen] = react().useState(false);
        const { FormRow } = forms();
        return element(react().Fragment, null,
            element(FormRow, { label, leading: icon ? element(FormRow.Icon, { source: assets.getAssetIDByName(icon) }) : undefined, trailing: element(reactNative().Text, { style: { color: "#A0A0A8", fontSize: 18 } }, open ? "⌄" : "›"), onPress: () => setOpen(!open) }),
            open ? element(reactNative().View, { style: noPadding ? null : { paddingHorizontal: 15 } }, children) : null);
    }
    const HelpMessage = props => element(reactNative().Text, { style: { color: "#A0A0A8", fontSize: 14, padding: 12 } }, props.children);
    const components = getters({}, {
        Forms: forms, General: reactNative, Button: lookup("Looks", "Colors", "Sizes"), HelpMessage: () => byName.one("HelpMessage") || HelpMessage,
        Alert: () => byDisplayName.one("FluxContainer(Alert)"), SafeAreaView: () => (findByProps("useSafeAreaInsets", "SafeAreaView") || reactNative()).SafeAreaView,
        Summary: () => Summary, ErrorBoundary: boundary, Codeblock: () => Codeblock, Search: () => Search,
        View: () => reactNative().View, Text: () => reactNative().Text, Switch: () => reactNative().Switch, Pressable: () => reactNative().Pressable,
        TextInput: () => reactNative().TextInput, ScrollView: () => reactNative().ScrollView,
    });

    // ---- Slash commands -----------------------------------------------------------------------------------------------
    const commandPatcher = K.patcher.createScope("korg-commands");
    let commands = [];
    let commandsPatched = false;
    function registerCommand(command, owned) {
        const module = common.commands;
        if (!module) throw new Error("Discord's command list was not found");
        if (!commandsPatched) {
            commandPatcher.after("getBuiltInCommands", module, ([type], result) => {
                const types = Array.isArray(type) ? type : [type];
                return Array.isArray(result) ? [...result, ...commands.filter(item => types.includes(item.type) && !(item.shouldHide && item.shouldHide() === false))] : result;
            });
            commandsPatched = true;
        }
        // Discord's own commands have negative ids; continue below the lowest so none collide.
        const lowest = Math.min(-1, ...module.getBuiltInCommands([1], true, false).map(item => parseInt(item.id, 10)).filter(Number.isFinite), ...commands.map(item => parseInt(item.id, 10)));
        command.id = String(lowest - 1);
        command.applicationId = command.applicationId || "-1";
        command.type = command.type || 1;
        command.inputType = 1;
        for (const [name, source] of [["displayName", "name"], ["untranslatedName", "name"], ["displayDescription", "description"], ["untranslatedDescription", "description"]]) if (command[name] === undefined) command[name] = command[source];
        for (const option of command.options || []) {
            if (option.displayName === undefined) option.displayName = option.name;
            if (option.displayDescription === undefined) option.displayDescription = option.description;
        }
        const execute = command.execute;
        command.execute = (args, context) => {
            Promise.resolve().then(() => execute.call(command, args, context)).then(result => {
                if (isObject(result)) findByProps("sendMessage", "receiveMessage").sendMessage(context.channel.id, result);
            }).catch(error => { K.reportError(`Command /${command.name} failed`, error); showToast(`/${command.name} failed`); });
        };
        commands.push(command);
        const unregister = () => { commands = commands.filter(item => item !== command); };
        if (owned) owned.push(unregister);
        return unregister;
    }

    // ---- The object itself --------------------------------------------------------------------------------------------
    const listed = item => ({ id: item.id, manifest: item.manifest || { name: item.name, description: item.description }, enabled: item.enabled, update: true });
    const pluginId = id => { const entry = K.plugins.list().find(item => item.id === id || item.inputUrl === id || `${item.inputUrl}/` === id); return entry ? entry.id : id; };
    const http = "https?:\\/\\/(?:www\\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\\.[a-zA-Z0-9()]{1,6}\\b(?:[-a-zA-Z0-9()@:%_+.~#?&/=]*)";
    const root = {
        metro: {
            common, find: filter => find(filter), findAll: filter => findAll(filter), findByProps: findForPlugin, findByPropsAll: (...props) => findAll(filters.props(props)),
            findByName: byName.one, findByNameAll: byName.all, findByDisplayName: byDisplayName.one, findByDisplayNameAll: byDisplayName.all,
            findByTypeName: byTypeName.one, findByTypeNameAll: byTypeName.all, findByStoreName,
        },
        constants: {
            DISCORD_SERVER: "https://discord.gg/n9QQ4XhhJP", GITHUB: "https://github.com/vendetta-mod", PROXY_PREFIX: "https://vd-plugins.github.io/proxy",
            HTTP_REGEX: new RegExp(`^${http}$`), HTTP_REGEX_MULTI: new RegExp(http, "g"),
            DISCORD_SERVER_ID: "1015931589865246730", PLUGINS_CHANNEL_ID: "1091880384561684561", THEMES_CHANNEL_ID: "1091880434939482202",
        },
        utils: {
            findInTree, findInReactTree, safeFetch, unfreeze: value => Object.isFrozen(value) ? { ...value } : value,
            without: (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))),
        },
        debug: { connectToDebugger() { throw new Error("Korg has no remote debugger yet"); }, getDebugInfo: () => ({ vendetta: { version: K.version, loader: "Korg" }, discord: { version: "353.0", build: 122208 }, os: { name: "iOS" } }) },
        ui: {
            components, assets, toasts: { showToast }, alerts: { showConfirmationAlert, showCustomAlert, showInputAlert },
        },
        plugins: {
            fetchPlugin: id => K.plugins.manage(() => K.plugins.update(pluginId(id))),
            installPlugin: (source, enabled = true) => K.plugins.manage(async () => { const item = await K.plugins.install(source, { kind: "manifest" }); if (enabled) await K.plugins.setEnabled(item.id, true); }),
            startPlugin: id => K.plugins.manage(() => K.plugins.setEnabled(pluginId(id), true)), stopPlugin: id => K.plugins.manage(() => K.plugins.setEnabled(pluginId(id), false)),
            removePlugin: id => K.plugins.manage(() => K.plugins.remove(pluginId(id))), getSettings: id => K.plugins.getSettings(pluginId(id)),
        },
        themes: {
            get themes() { return Object.fromEntries(K.discordThemes.list().map(theme => [theme.id, { id: theme.id, selected: theme.selected, data: K.discordThemes.get(theme.id).data }])); },
            getCurrentTheme: () => { const theme = K.discordThemes.list().find(item => item.selected); return theme ? { id: theme.id, selected: true, data: K.discordThemes.get(theme.id).data } : null; },
            fetchTheme: id => K.discordThemes.install(id),
            installTheme: id => K.discordThemes.install(id),
            selectTheme: id => K.discordThemes.select(id === "default" ? null : id),
            removeTheme: id => K.discordThemes.remove(id),
            updateThemes: () => Promise.all(K.discordThemes.list().map(theme => K.discordThemes.install(theme.id))),
        },
        commands: { registerCommand: command => registerCommand(command) },
        storage: {
            createProxy, useProxy, createStorage, wrapSync, awaitSyncWrapper: store => awaitStorage(store),
            createMMKVBackend: name => namedBackend("korg.vendetta.stores", String(name)), createFileBackend: name => namedBackend("korg.vendetta.files", String(name)),
        },
        settings: {},
        loader: { identity: undefined, config: { customLoadUrl: { enabled: false, url: "" }, loadReactDevTools: false } },
        logger: Object.fromEntries(["log", "info", "warn", "error", "time", "trace", "verbose"].map(level => [level, (...values) => (K.log[level] || K.log.info)(...values)])),
        version: `korg-${K.version}`,
        unload() {},
    };
    getters(root.metro, { modules: () => Object.fromEntries(K.metro.table) });
    getters(root.ui, { semanticColors: () => { resolver(); return tokens().default.colors; }, rawColors: () => tokens().default.unsafe_rawColors });
    getters(root.plugins, { plugins: () => Object.fromEntries(K.plugins.list().map(item => [item.inputUrl, listed(item)])) });

    // Stands for a part of Discord that is gone: it can be read, called, patched and drawn, and does nothing.
    const STAND_IN = Symbol("korg.standIn");
    const REACT_READS = new Set(["then", "$$typeof", "defaultProps", "propTypes", "contextType", "contextTypes", "childContextTypes", "getDerivedStateFromProps", "getDerivedStateFromError", "displayName", "name", "length", "toJSON"]);
    function standIn() {
        const parts = new Map();
        return new Proxy(function () { return null; }, {
            get(target, key) {
                if (key === STAND_IN) return true;
                if (typeof key === "symbol" || REACT_READS.has(key)) return undefined;
                if (Object.prototype.hasOwnProperty.call(target, key) && key !== "prototype") return target[key];
                if (!parts.has(key)) parts.set(key, standIn());
                return parts.get(key);
            },
        });
    }
    const isStandIn = value => typeof value === "function" && value[STAND_IN] === true;

    // Vendetta puts these two on the global object, and most plugins draw with them.
    function shareReact() {
        const modules = { React: react, ReactNative: reactNative };
        for (const name of Object.keys(modules)) {
            if (globalThis[name]) continue;
            try { globalThis[name] = modules[name](); } catch { /* Not loaded yet; the next plugin tries again. */ }
        }
    }

    // One plugin's view of the API. What it registers is remembered, so turning it off leaves nothing behind. With
    // `lenient`, a lookup that finds nothing answers with a stand-in instead of undefined.
    function createForPlugin(item, scope, lenient) {
        const owned = [];
        const missing = [];
        const found = { nothing: 0, used: 0 };
        const looking = search => (...args) => {
            const result = search(...args);
            if (result !== undefined && result !== null) return result;
            found.nothing += 1;
            if (!lenient) return result;
            const wanted = args.filter(arg => typeof arg === "string").join(", ") || "something";
            missing.push(wanted);
            K.log.warn(`${item.name}: Discord no longer has ${wanted}`);
            return standIn();
        };
        const once = type => (name, object, callback, oneTime = false) => {
            const home = isObject(object) && homes.get(object);
            if (home) [name, object] = home(name) || [name, undefined];
            // Discord changes under old plugins. A patch whose target is gone costs that one feature, not the whole plugin.
            const descriptor = isObject(object) && Object.getOwnPropertyDescriptor(object, name);
            if (!isObject(object) || isStandIn(object) || typeof object[name] !== "function" || isStandIn(object[name]) || (descriptor && !descriptor.configurable && !descriptor.writable)) {
                missing.push(String(name));
                K.log.warn(`${item.name}: Discord no longer has ${String(name)} where the plugin expects it`);
                return () => false;
            }
            found.used += 1;
            if (!oneTime) return scope.patcher[type](name, object, callback);
            const unpatch = scope.patcher[type](name, object, function (...args) { unpatch(); return callback.apply(this, args); });
            return unpatch;
        };
        const log = K.makeLogger(item.name || item.id);
        const api = Object.create(null, Object.getOwnPropertyDescriptors(root));
        api.patcher = { before: once("before"), after: once("after"), instead: once("instead"), unpatchAll: scope.unpatchAll };
        api.commands = { registerCommand: command => { found.used += 1; return registerCommand(command, owned); } };
        api.metro = Object.create(null, Object.getOwnPropertyDescriptors(root.metro));
        for (const name of ["find", "findByProps", "findByName", "findByDisplayName", "findByTypeName", "findByStoreName"]) api.metro[name] = looking(root.metro[name]);
        api.logger = Object.fromEntries(["log", "info", "warn", "error", "time", "trace", "verbose"].map(level => [level, (...values) => (log[level] || log.info)(...values)]));
        return { api, missing, found, dispose() { owned.splice(0).forEach(undo => undo()); } };
    }
    K.vendetta = { root, createForPlugin, shareReact, createStorage, find, findAll, findByProps, findByStoreName, byPath, assets, showToast, components, common, tokens, showConfirmationAlert, showInputAlert,
        status: () => ({ crawled, crawlAllowed }) };

    // Plugins and their settings screens also read the global, outside the function they are started with.
    const shared = createForPlugin({ id: "korg-global", name: "Global" }, K.createCompatibility("korg-global")).api;
    const window = isObject(globalThis.window) ? globalThis.window : globalThis;
    for (const target of new Set([globalThis, window])) {
        for (const name of ["vendetta", "bunny"]) {
            try { Object.defineProperty(target, name, { configurable: true, enumerable: false, writable: true, value: shared }); } catch (error) { K.log.warn(`Could not expose ${name}`, error); }
        }
    }
})(globalThis.__KORG_INTERNAL__);
