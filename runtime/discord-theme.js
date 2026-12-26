(function (K) {
    "use strict";
    // Recolors all of Discord from a Vendetta/Bunny theme file. Discord keeps every color in two tables: RawColor holds
    // hex values, and SemanticColor names a raw color for each of its own themes. Both are changed once, as the module
    // that holds them loads and before any screen reads them, so nothing in Discord has to be patched and turning a theme
    // off is a matter of not applying it on the next start.
    const MAX_THEME = 512 * 1024;
    const DARK = ["dark", "darker", "midnight"];
    const disk = K.storage.createScope("korg.discord.themes").AsyncStorage;
    const listeners = new Set();
    let state = { selected: null, themes: {} };
    let loadError = null;
    let applied = null;
    let appliedVersion;   // Tells an updated copy of the theme on screen from the one in use.
    let applyError = null;
    let tokens = null;    // Discord's color module.
    let original = null;  // Its tables as they were before any theme.
    // The loader reads this before JavaScript runs: Discord draws messages in native code, from its own copy of the colors.
    const NATIVE_COLORS = "korg.theme:native";
    const MESSAGES = "modules/messages/native/MessagesRenderer.tsx";
    const bridge = globalThis.__KORG_NATIVE__;
    const native = bridge && typeof bridge.storage === "function" ? bridge.storage : null;

    // Themes made for older versions use color names Discord has since replaced: new name <- the old ones it took over from.
    const RENAMED = {
        BACKGROUND_BASE_LOWEST: ["BG_BASE_TERTIARY", "BACKGROUND_TERTIARY", "BACKGROUND_SECONDARY_ALT"],
        BACKGROUND_BASE_LOWER: ["BG_BASE_PRIMARY", "BACKGROUND_MOBILE_PRIMARY", "BACKGROUND_PRIMARY", "CHAT_BACKGROUND"],
        BACKGROUND_BASE_LOW: ["BG_BASE_SECONDARY", "BACKGROUND_MOBILE_SECONDARY", "BACKGROUND_SECONDARY"],
        BACKGROUND_SURFACE_HIGH: ["BG_SURFACE_OVERLAY", "BACKGROUND_FLOATING", "CARD_PRIMARY_BG", "BACKGROUND_SECONDARY"],
        BACKGROUND_SURFACE_HIGHEST: ["BACKGROUND_NESTED_FLOATING", "BG_SURFACE_RAISED", "BACKGROUND_FLOATING"],
        CARD_BACKGROUND_DEFAULT: ["CARD_PRIMARY_BG", "DEPRECATED_CARD_BG", "BACKGROUND_SECONDARY"],
        CARD_SECONDARY_BACKGROUND_DEFAULT: ["CARD_SECONDARY_BG", "BACKGROUND_SECONDARY_ALT"],
        CHANNEL_BACKGROUND_DEFAULT: ["BACKGROUND_PRIMARY"],
        CHAT_INPUT_BACKGROUND: ["CHANNELTEXTAREA_BACKGROUND", "INPUT_BACKGROUND"],
        MOBILE_CHATINPUT_BACKGROUND_DEFAULT: ["CHANNELTEXTAREA_BACKGROUND", "INPUT_BACKGROUND"],
        MOBILE_ACTIONSHEET_BACKGROUND: ["BACKGROUND_FLOATING", "BACKGROUND_MOBILE_SECONDARY", "BACKGROUND_SECONDARY"],
        MOBILE_ALERT_BACKGROUND_DEFAULT: ["BACKGROUND_FLOATING", "BACKGROUND_SECONDARY"],
        MOBILE_FLOATINGBAR_BACKGROUND: ["BACKGROUND_FLOATING", "BACKGROUND_SECONDARY_ALT"],
        MOBILE_TOAST_BACKGROUND_DEFAULT: ["BACKGROUND_FLOATING"],
        MOBILE_EMBED_BACKGROUND_DEFAULT: ["BACKGROUND_SECONDARY"],
        MOBILE_KEYBOARD_PANEL_BACKGROUND: ["EXPRESSION_PICKER_BG", "BACKGROUND_SECONDARY"],
        MOBILE_EXPRESSION_PICKER_BACKGROUND_DEFAULT: ["EXPRESSION_PICKER_BG", "BACKGROUND_SECONDARY"],
        BACKGROUND_MOD_SUBTLE: ["BG_MOD_SUBTLE", "BACKGROUND_MODIFIER_HOVER"],
        BACKGROUND_MOD_NORMAL: ["BACKGROUND_MODIFIER_ACTIVE"],
        BACKGROUND_MOD_STRONG: ["BG_MOD_STRONG", "BACKGROUND_MODIFIER_SELECTED"],
        TEXT_DEFAULT: ["TEXT_NORMAL"],
        TEXT_STRONG: ["HEADER_PRIMARY"],
        TEXT_SUBTLE: ["HEADER_SECONDARY"],
        MOBILE_TEXT_HEADING_PRIMARY: ["HEADER_PRIMARY"],
        INTERACTIVE_TEXT_DEFAULT: ["INTERACTIVE_NORMAL"], INTERACTIVE_TEXT_HOVER: ["INTERACTIVE_HOVER"], INTERACTIVE_TEXT_ACTIVE: ["INTERACTIVE_ACTIVE"],
        INTERACTIVE_ICON_DEFAULT: ["INTERACTIVE_NORMAL"], INTERACTIVE_ICON_HOVER: ["INTERACTIVE_HOVER"], INTERACTIVE_ICON_ACTIVE: ["INTERACTIVE_ACTIVE"],
        MOBILE_HEADER_ICON_DEFAULT: ["INTERACTIVE_NORMAL"], MOBILE_GUILDBAR_ICON_DEFAULT: ["INTERACTIVE_NORMAL"],
    };

    // "#RGB", "#RRGGBB", "#RRGGBBAA", "rgb()", "hsl()" and "transparent" become Discord's hex form; anything else is ignored.
    function hex(value) {
        if (typeof value !== "string") return undefined;
        const text = value.trim().toLowerCase();
        if (text === "transparent") return "#00000000";
        if (/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/.test(text)) return text;
        if (/^#[0-9a-f]{3,4}$/.test(text)) return `#${Array.from(text.slice(1), digit => digit + digit).join("")}`;
        const hue = /^hsla?\(\s*(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:[\s,/]+([\d.]+)(%?))?\s*\)$/.exec(text);
        if (hue) {
            const [h, s, l] = [((+hue[1] % 360) + 360) % 360 / 30, Math.min(1, hue[2] / 100), Math.min(1, hue[3] / 100)];
            const channel = offset => { const k = (offset + h) % 12; return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
            return hex(`rgba(${channel(0)}, ${channel(8)}, ${channel(4)}${hue[4] === undefined ? "" : `, ${hue[4]}${hue[5] || ""}`})`);
        }
        const parts = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+)(%?))?\s*\)$/.exec(text);
        if (!parts) return undefined;
        const byte = number => Math.max(0, Math.min(255, Math.round(number))).toString(16).padStart(2, "0");
        const alpha = parts[4] === undefined ? "" : byte(Number(parts[4]) * (parts[5] ? 2.55 : 255));
        return `#${byte(+parts[1])}${byte(+parts[2])}${byte(+parts[3])}${alpha}`;
    }
    // Reduces the theme formats in use (1, 2 and 3) to { semantic: { NAME: [dark, light] }, raw: { NAME: hex } }.
    function parse(data) {
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("This is not a theme file");
        const semantic = {};
        const raw = {};
        const main = data.spec === 3 && data.main && typeof data.main === "object" ? data.main : null;
        const names = main ? main.semantic : data.semanticColors || data.theme_color_map;
        const values = main ? main.raw : { ...data.colours, ...data.colors, ...data.unsafe_colors, ...data.rawColors };
        if (!names && !Object.keys(values || {}).length) throw new Error("This is not a theme file");
        for (const [name, value] of Object.entries(values || {})) { const color = hex(value); if (color) raw[name] = color; }
        for (const [name, value] of Object.entries(names || {})) {
            if (main) {
                const source = value && typeof value === "object" ? value.value : value;
                const color = hex(source);
                const entry = color || typeof source === "string" ? { color, raw: color ? undefined : source, opacity: value && typeof value.opacity === "number" ? value.opacity : 1 } : null;
                if (entry) semantic[name] = data.type === "light" ? [null, entry] : [entry, null];
            } else if (Array.isArray(value)) {
                const pair = value.slice(0, 2).map(item => { const color = hex(item); return color ? { color, opacity: 1 } : null; });
                if (pair[0] || pair[1]) semantic[name] = pair;
            }
        }
        return { semantic, raw };
    }
    function apply(module, data) {
        const { semantic, raw } = parse(data);
        const { SemanticColor, RawColor } = module;
        for (const [name, color] of Object.entries(raw)) if (name in RawColor) RawColor[name] = color;
        let sequence = 0;
        let changed = 0;
        Object.keys(SemanticColor).forEach(name => {
            const old = semantic[name] ? name : (RENAMED[name] || []).find(candidate => semantic[candidate]);
            if (!old) return;
            semantic[old].forEach((entry, index) => {
                if (!entry) return;
                let source = entry.raw;
                if (!source) { source = `KORG_${sequence++}`; RawColor[source] = entry.color; } else if (!(source in RawColor)) return;
                for (const theme of index ? ["light"] : DARK) SemanticColor[name][theme] = { raw: source, opacity: entry.opacity };
            });
            changed += 1;
        });
        return changed;
    }

    const copy = module => ({
        RawColor: { ...module.RawColor },
        SemanticColor: Object.fromEntries(Object.entries(module.SemanticColor).map(([name, themes]) => [name, { ...themes }])),
    });
    function resolve(tables, name, theme) {
        const entry = tables.SemanticColor[name][theme];
        const color = entry && hex(tables.RawColor[entry.raw]);
        if (!color) return null;
        const alpha = parseInt(color.slice(7) || "ff", 16) * (typeof entry.opacity === "number" ? entry.opacity : 1);
        return color.slice(0, 7) + Math.round(alpha).toString(16).padStart(2, "0");
    }
    // Every color a theme changes, as { NAME: [dark, light] }, including those it only reaches through a raw color.
    function changes(data) {
        const themed = { RawColor: { ...original.RawColor }, SemanticColor: copy(original).SemanticColor };
        apply(themed, data);
        const result = {};
        Object.keys(original.SemanticColor).forEach(name => {
            const pair = ["darker", "light"].map(theme => { const color = resolve(themed, name, theme); return color === resolve(original, name, theme) ? null : color; });
            if (pair[0] || pair[1]) result[name] = pair;
        });
        return result;
    }
    function shareWithNative() {
        if (!native) return;
        try {
            const theme = state.selected && state.themes[state.selected];
            const text = theme && original ? JSON.stringify(changes(theme.data)) : null;
            if (text === native("get", NATIVE_COLORS)) return;
            if (text) native("set", NATIVE_COLORS, text); else native("remove", NATIVE_COLORS, "");
        } catch (error) { K.log.warn("The theme's message colors could not be saved", error); }
    }
    function background(data) {
        const source = data.spec === 3 && data.main ? data.main.background : data.background;
        if (!source || typeof source.url !== "string" || !/^(?:https:|data:image\/)/i.test(source.url)) return null;
        const strength = [source.opacity, source.alpha].find(value => typeof value === "number");
        return { url: source.url, blur: typeof source.blur === "number" ? source.blur : 0, opacity: strength === undefined ? 1 : Math.max(0, Math.min(1, strength)) };
    }
    // Discord's current setting: light, dark, darker or midnight.
    function shownTheme() {
        try { const store = K.metro.findByStoreName("ThemeStore"); return store && tokens.SemanticColor.BACKGROUND_BASE_LOWER[store.theme] ? store.theme : "darker"; } catch { return "darker"; }
    }
    // Puts the theme's picture behind the messages and lets it show through the list's own background.
    function showBackground(memo, picture) {
        K.patcher.createScope("korg-theme").after("type", memo, (_args, result) => {
            const { React, ReactNative } = K.metro.common;
            if (!React.isValidElement(result)) return undefined;
            const fade = element => {
                if (!React.isValidElement(element)) return element;
                const props = element.props;
                if ("HACK_fixModalInteraction" in props) {
                    const base = resolve(tokens, "BACKGROUND_BASE_LOWER", shownTheme()) || "#000000ff";
                    const veil = base.slice(0, 7) + Math.round((1 - picture.opacity) * 255).toString(16).padStart(2, "0");
                    return React.cloneElement(element, { style: [props.style, { backgroundColor: veil }] });
                }
                const children = props.children;
                if (Array.isArray(children)) {
                    const next = children.map(fade);
                    return next.some((child, index) => child !== children[index]) ? React.cloneElement(element, undefined, ...next) : element;
                }
                const next = fade(children);
                return next === children ? element : React.cloneElement(element, undefined, next);
            };
            return React.createElement(ReactNative.ImageBackground, { source: { uri: picture.url }, blurRadius: picture.blur, style: { flex: 1 } }, fade(result));
        });
    }

    function emit() { for (const listener of listeners) { try { listener(); } catch (error) { K.log.warn("Theme listener failed", error); } } }
    // Changes are made one after another, each starting from the result of the one before.
    let queue = Promise.resolve();
    function change(edit) {
        const result = queue.then(async () => {
            const next = edit(state);
            await disk.setItem("state", JSON.stringify(next));
            state = next;
            shareWithNative();
            emit();
        });
        queue = result.catch(() => {});
        return result;
    }
    const list = () => Object.entries(state.themes).map(([id, theme]) => ({ id, name: theme.name, description: theme.description, selected: id === state.selected, active: id === applied }));
    // Downloads a theme. Returns null when the link turns out to hold something other than a theme.
    async function install(url) {
        if (!/^https:\/\//i.test(url)) throw new Error("The link must start with https://");
        const text = await K.download(url, response => response.text());
        if (text.length > MAX_THEME) return null;
        let data;
        try { data = JSON.parse(text.replace(/^\uFEFF/, "")); parse(data); } catch { return null; }
        const theme = { name: String(data.name || data.display && data.display.name || "Theme").slice(0, 100), description: String(data.description || data.display && data.display.description || "").slice(0, 300), savedAt: Date.now(), data };
        await change(current => ({ ...current, themes: { ...current.themes, [url]: theme } }));
        return { id: url, name: theme.name };
    }
    async function select(id) {
        await change(current => {
            if (id !== null && !current.themes[id]) throw new Error("Theme is not installed");
            return { ...current, selected: id };
        });
    }
    async function remove(id) {
        await change(current => {
            const { [id]: _removed, ...themes } = current.themes;
            return { selected: current.selected === id ? null : current.selected, themes };
        });
    }

    // Discord's screens are built moments after start-up, so the choice has to be read without waiting.
    try {
        const text = native ? native("get", "korg:korg.discord.themes:state") : null;
        const saved = text ? JSON.parse(text) : null;
        if (saved && saved.themes && typeof saved.themes === "object") state = { selected: saved.selected || null, themes: saved.themes };
    } catch (error) { loadError = String(error && error.message || error); }
    const chosen = !(K.recovery && K.recovery.active) && state.selected && state.themes[state.selected] ? state.selected : null;
    let picture = chosen ? background(state.themes[chosen].data) : null;
    const stop = K.metro.subscribe(exports => {
        if (!tokens && exports && typeof exports === "object" && Object.getOwnPropertyDescriptor(exports, "SemanticColor") && !K.metro.claimsEverything(exports)) {
            tokens = exports;
            original = copy(exports);
            if (chosen) {
                try { apply(exports, state.themes[chosen].data); applied = chosen; appliedVersion = state.themes[chosen].savedAt; }
                catch (error) { applyError = String(error && error.message || error); K.reportError("The theme could not be applied", error); }
            }
            shareWithNative();
        }
        if (picture && tokens && K.metro.paths.has(MESSAGES)) {
            const module = K.metro.table.get(K.metro.paths.get(MESSAGES));
            const memo = module && module.exports && module.exports.default;
            if (memo && typeof memo.type === "function") {
                const wanted = picture;
                picture = null;
                try { showBackground(memo, wanted); } catch (error) { K.reportError("The theme's picture could not be shown", error); }
            }
        }
        if (tokens && !picture) Promise.resolve().then(() => stop());
    });
    K.discordThemes = { list, install, select, remove, parse, apply, get: id => state.themes[id], subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        status: () => ({ selected: state.selected, active: applied, restartNeeded: ((state.selected || null) !== applied || Boolean(applied) && state.themes[applied].savedAt !== appliedVersion) && !(K.recovery && K.recovery.active), error: loadError || applyError }) };
})(globalThis.__KORG_INTERNAL__);
