(function (K) {
    "use strict";

    const STORE_KEY = "korg.runtime.plugins.v1";
    const MAX_SOURCE = 2 * 1024 * 1024;
    const entries = new Map();
    const active = new Map();
    const listeners = new Set();
    const storage = K.storage.createScope(STORE_KEY);
    let queue = Promise.resolve();
    let initialization;
    let initialized = false;
    let initializationError = null;

    function message(error) { return String(error && error.message || error); }
    function snapshot() {
        return Array.from(entries.values(), item => ({ ...item, source: undefined, active: active.has(item.id), hasSettings: Boolean(getSettings(item.id)) }));
    }
    function emit() {
        for (const listener of listeners) {
            try { listener(snapshot()); } catch (error) { K.log.warn("Plugin listener failed", error); }
        }
    }
    async function persist(changed) {
        const items = changed || entries;
        await storage.AsyncStorage.setItem("registry", JSON.stringify({ version: 1, plugins: Array.from(items.values()) }));
        if (typeof storage.flush === "function") await storage.flush();
    }
    function serialized(work) {
        const result = queue.then(work);
        queue = result.catch(() => {});
        return result;
    }
    function makeId(url) { return `remote-${encodeURIComponent(url)}`; }
    function validHttps(value) {
        const text = String(value).trim();
        let parsed;
        try { parsed = new URL(text); }
        catch { throw new Error("Enter a valid HTTPS URL"); }
        // Some React Native versions leave getters unimplemented: they return nothing or throw.
        let protocol;
        try { protocol = parsed.protocol; } catch { protocol = undefined; }
        if (String(protocol || text.split(":")[0] + ":").toLowerCase() !== "https:") throw new Error("Only HTTPS plugin URLs are accepted");
        if (typeof parsed.href !== "string" || !/^https:\/\/[^/\s?#]+/i.test(parsed.href)) throw new Error("Enter a valid HTTPS URL");
        let href = parsed.href;
        // React Native's URL polyfill appends "/" to what it is given (older versions even after a query string),
        // which turns .../plugin.js into .../plugin.js/. WHATWG URLs only add a slash to a bare origin, where fetch
        // treats both spellings alike, so keep the caller's spelling.
        if (href === text + "/") href = text;
        return href;
    }
    // Resolve a validated relative path against a base URL by string, independent of the host's URL class.
    function resolveRelative(base, relative) {
        const match = /^(https:\/\/[^/?#]+)(\/[^?#]*)?/i.exec(base);
        if (!match) throw new Error("Enter a valid HTTPS URL");
        const path = match[2] || "/";
        return validHttps(match[1] + path.slice(0, path.lastIndexOf("/") + 1) + relative.replace(/^(?:\.\/)+/, ""));
    }
    function utf8Size(text) {
        if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
        let size = 0;
        for (let index = 0; index < text.length; index++) {
            const code = text.charCodeAt(index);
            if (code < 0x80) size++;
            else if (code < 0x800) size += 2;
            else if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xDC00 && text.charCodeAt(index + 1) <= 0xDFFF) { size += 4; index++; }
            else size += 3;
        }
        return size;
    }
    async function fetchText(url, limit) {
        if (typeof fetch !== "function") throw new Error("This runtime does not provide fetch");
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timer = controller && typeof setTimeout === "function" ? setTimeout(() => controller.abort(), 20000) : null;
        try {
            const response = await fetch(url, { redirect: "follow", ...(controller ? { signal: controller.signal } : {}) });
            if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`);
            const finalUrl = validHttps(response.url || url);
            const length = Number(response.headers && response.headers.get("content-length"));
            if (Number.isFinite(length) && length > limit) throw new Error("Downloaded file exceeds the 2 MiB limit");
            const text = await response.text();
            if (utf8Size(text) > limit) throw new Error("Downloaded file exceeds the 2 MiB limit");
            return { text, url: finalUrl };
        } finally { if (timer !== null) clearTimeout(timer); }
    }
    function parseManifest(text) {
        let manifest;
        try { manifest = JSON.parse(text); } catch { throw new Error("Plugin manifest is not valid JSON"); }
        if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Plugin manifest must be an object");
        if (typeof manifest.name !== "string" || !manifest.name.trim()) throw new Error("Plugin manifest needs a name");
        if (manifest.main !== undefined) {
            let decoded = null;
            if (typeof manifest.main === "string") { try { decoded = decodeURIComponent(manifest.main); } catch { decoded = null; } }
            // Check the percent-decoded path too: %2e%2e/x.js would otherwise climb out of the manifest directory.
            if (decoded === null || !manifest.main || manifest.main.includes("..") || decoded.includes("..") || /[\\\u0000-\u001f]/.test(decoded) || /^[\\/]|^[a-z][a-z0-9+.-]*:/i.test(manifest.main)) {
                throw new Error("Manifest main must be a relative bundle path");
            }
        }
        return manifest;
    }
    function isJsonObject(text) {
        if (!/^\s*\{/.test(text)) return false;
        // A script can be a plain JSON object too; only one with a name can be a manifest.
        try { const value = JSON.parse(text); return typeof value.name === "string" && Boolean(value.name.trim()); } catch { return false; }
    }
    async function resolveSource(input, kind) {
        let url = validHttps(input);
        if (kind !== "bundle" && kind !== "manifest") throw new Error("Choose a bundle URL or a manifest URL");
        // Vendetta plugins are linked by their folder.
        const [path] = url.split(/[?#]/);
        if (path.endsWith("/")) { url = `${path}manifest.json${url.slice(path.length)}`; kind = "manifest"; }
        const result = await fetchText(url, MAX_SOURCE);
        // A link need not say what it leads to. A named JSON object is a manifest.
        if (kind === "bundle" && !isJsonObject(result.text)) {
            if (/^\s*</.test(result.text)) throw new Error("That link leads to a web page, not a plugin");
            const name = url.split(/[?#]/)[0].split("/").pop() || "Remote plugin";
            return { ...result, name, description: "", manifestUrl: null, manifest: { name } };
        }
        const manifest = parseManifest(result.text);
        const bundle = await fetchText(resolveRelative(result.url, manifest.main || "index.js"), MAX_SOURCE);
        return { ...bundle, name: manifest.name.trim(), description: typeof manifest.description === "string" ? manifest.description : "", manifestUrl: result.url, manifest };
    }
    function evaluate(item, api) {
        const source = item.source;
        const module = { exports: {} };
        const requirePlugin = name => {
            if (name === "react" || name === "react-native") {
                const provided = K.ui && K.ui.modules && K.ui.modules[name];
                return provided || K.metro.common[name === "react" ? "React" : "ReactNative"];
            }
            if (name === "vendetta" || name === "bunny") return api[name];
            const match = /^@(vendetta|bunny)\/(metro(?:\/common)?|patcher|storage|logger|ui(?:\/(?:components|toasts|alerts|assets))?|plugin|plugins|utils|constants|commands|debug)$/.exec(name);
            if (match) {
                const parts = match[2].split("/");
                const target = api[match[1]][parts[0]];
                if (target !== undefined) return parts[1] ? target[parts[1]] : target;
            }
            throw new Error(`Plugin dependency is not available: ${name}`);
        };
        let compiled;
        let expression = true;
        // Vendetta bundles are one expression, usually ended by a semicolon and sometimes a source map comment.
        const body = source.replace(/;\s*(?:\/\/[^\n]*(?:\n\s*|$))*$/, "");
        try { compiled = new Function("vendetta", "bunny", "module", "exports", "require", `return (${body}\n);`); }
        catch (error) {
            // Only compilation may fall back. A SyntaxError thrown by plugin code must run once.
            if (!(error instanceof SyntaxError)) throw error;
            expression = false;
            compiled = new Function("vendetta", "bunny", "module", "exports", "require", source);
        }
        const result = compiled(api.vendetta, api.bunny, module, module.exports, requirePlugin);
        let value = expression && result != null ? result : module.exports;
        if (value && value.default) value = value.default;
        // Some bundles wrap the plugin in a function that returns it.
        if (typeof value === "function" && value.length === 0 && item.manifestUrl) {
            const made = value();
            // An async function is the plugin's own start, already under way, and a returned function is how to undo a
            // start that already happened. Any other result is the plugin.
            if (made && typeof made.then === "function") value = { onLoad: () => made };
            else if (typeof made === "function" && !made.default) value = { onUnload: made };
            else value = made && made.default || made || {};
        }
        if (typeof value === "function") value = { onLoad: value };
        if (!value || typeof value !== "object") throw new Error("Plugin bundle must export an object or lifecycle function");
        return value;
    }
    function cleanup(scope) {
        try {
            if (typeof scope.unpatchAll === "function") scope.unpatchAll();
            else if (scope.patcher && typeof scope.patcher.unpatchAll === "function") scope.patcher.unpatchAll();
        } catch (error) { K.log.error("Plugin patch cleanup failed", error); }
        try { if (typeof scope.dispose === "function") scope.dispose(); } catch (error) { K.log.error("Plugin cleanup failed", error); }
    }
    let hooks = 0;
    async function inHook(callback) { hooks += 1; try { return await callback(); } finally { hooks -= 1; } }
    // For plugins that manage other plugins. Work asked for while a plugin starts or stops can only run afterwards, so
    // that plugin is not made to wait for it: it would wait forever. It runs in the order asked, each after the last, so
    // a plugin can be installed and then started.
    let later = Promise.resolve();
    function manage(work) {
        if (!hooks) return work();
        later = later.then(work).catch(error => K.log.error("A plugin could not change another one", error));
        return Promise.resolve();
    }
    // Old plugins often need one thing Discord has since removed, next to others that are still there. When a plugin stops
    // on something it could not find, it is started once more with harmless stand-ins for what is gone.
    async function start(item) {
        if (active.has(item.id)) return;
        const first = await attempt(item, false);
        if (!first.error) return;
        let error = first.error;
        if (first.lookedInVain && error instanceof TypeError) {
            const second = await attempt(item, true);
            if (!second.error) return;
            error = second.used ? second.error : new Error("This plugin needs parts of Discord that no longer exist", { cause: error });
        }
        if (typeof K.reportError === "function") K.reportError(`Plugin ${item.name} failed to start`, first.error);
        throw error;
    }
    async function attempt(item, lenient) {
        const scope = K.createCompatibility(item.id);
        const session = K.vendetta ? K.vendetta.createForPlugin(item, scope, lenient) : null;
        if (session) scope.dispose = session.dispose;
        try {
            if (session) K.vendetta.shareReact();
            const vendetta = session ? session.api : scope.vendetta || scope;
            const bunny = session ? session.api : scope.bunny || scope;
            const disk = scope.storage && scope.storage.AsyncStorage;
            const ownStorage = session ? await K.vendetta.createStorage({
                get: async () => JSON.parse(await disk.getItem("settings") || "{}"),
                set: value => disk.setItem("settings", JSON.stringify(value)),
            }) : await (scope.storage || vendetta.storage).createStorage("settings", { defaults: {} });
            for (const api of new Set([vendetta, bunny])) {
                api.plugin = { id: item.id, manifest: item.manifest || { name: item.name, description: item.description }, options: item.options || {}, storage: ownStorage };
            }
            if (K.recovery) K.recovery.starting(item.id);
            const plugin = await inHook(async () => {
                const made = evaluate(item, { vendetta, bunny });
                if (typeof made.onLoad === "function") await made.onLoad();
                if (lenient && !session.found.used) {
                    // It ran to the end, so it gets to undo what Korg can't see, such as listeners.
                    try { if (typeof made.onUnload === "function") await made.onUnload(); } catch (error) { K.log.warn("A plugin could not undo its start", error); }
                    throw new Error("Nothing the plugin changes is left");
                }
                return made;
            });
            item.partial = Boolean(session && session.missing.length);
            active.set(item.id, { plugin, scope });
            return {};
        } catch (error) {
            cleanup(scope);
            return { error, lookedInVain: Boolean(session && session.found.nothing), used: session ? session.found.used : 0 };
        }
        finally { if (K.recovery) K.recovery.starting(null); }
    }
    async function stop(item) {
        const record = active.get(item.id);
        if (!record) return;
        active.delete(item.id);
        try { if (typeof record.plugin.onUnload === "function") await inHook(() => record.plugin.onUnload()); }
        finally { cleanup(record.scope); }
    }
    async function startEnabled() {
        for (const item of entries.values()) {
            if (!item.enabled) continue;
            try { await start(item); item.error = null; }
            catch (error) { item.error = message(error); K.log.error(`Plugin ${item.name} failed to start`, error); }
        }
    }
    // Ends recovery: the plugins that were left off start again.
    async function resume() {
        await initialize();
        return serialized(async () => { if (K.recovery) K.recovery.active = false; await startEnabled(); emit(); });
    }
    function initialize() {
        if (initialization) return initialization;
        if (initialized) return Promise.resolve(snapshot());
        initialization = Promise.resolve().then(async () => {
            try {
                const raw = await storage.AsyncStorage.getItem("registry");
                const saved = raw == null ? null : JSON.parse(raw);
                if (saved != null && (saved.version !== 1 || !Array.isArray(saved.plugins))) throw new Error("Invalid plugin registry; cache left unchanged");
                const loaded = new Map();
                for (const item of saved && saved.plugins || []) {
                    if (!item || typeof item.source !== "string" || utf8Size(item.source) > MAX_SOURCE) throw new Error("Invalid cached plugin; cache left unchanged");
                    const inputUrl = validHttps(item.inputUrl || item.manifestUrl || item.url);
                    item.url = validHttps(item.url);
                    const id = makeId(inputUrl);
                    loaded.set(id, { ...item, id, inputUrl, kind: item.kind || (item.manifestUrl ? "manifest" : "bundle"), manifest: item.manifest || { name: item.name, description: item.description } });
                }
                for (const [id, item] of loaded) entries.set(id, item);
                initialized = true;
                initializationError = null;
                const culprit = K.recovery && K.recovery.culprit && entries.get(K.recovery.culprit);
                if (culprit && culprit.enabled) {
                    Object.assign(culprit, { enabled: false, error: "Discord closed while this plugin was starting, so Korg turned it off." });
                    try { await persist(); } catch (error) { K.log.error("Could not save that a plugin was turned off", error); }
                }
                if (!(K.recovery && K.recovery.active)) await startEnabled();
                emit();
                return snapshot();
            } catch (error) {
                initializationError = message(error);
                K.log.error("Could not load remote plugin registry; writes blocked until retry", error);
                emit();
                throw error;
            } finally { initialization = null; }
        });
        // Callers still receive the rejection, but startup may intentionally proceed without awaiting it.
        initialization.catch(() => {});
        return initialization;
    }
    async function replace(previous, item) {
        const next = new Map(entries);
        next.set(item.id, item);
        // Never stop an enabled plugin or discard its cache until the new cache is saved.
        try { await persist(next); }
        catch (error) {
            try { await persist(); } catch (saveError) { K.log.error("Could not restore plugin cache after save failure", saveError); }
            throw error;
        }
        try {
            if (previous) await stop(previous);
            if (item.enabled) await start(item);
            entries.set(item.id, item);
        } catch (error) {
            if (previous) previous.error = message(error);
            try { await persist(); } catch (saveError) { K.log.error("Could not restore plugin cache", saveError); }
            if (previous && previous.enabled && !active.has(previous.id)) {
                try { await start(previous); } catch (startError) { K.log.error("Could not restart previous plugin", startError); }
            }
            emit();
            throw error;
        }
        emit();
        return snapshot().find(entry => entry.id === item.id);
    }
    async function install(url, options) {
        await initialize();
        const kind = typeof options === "string" ? options : options && options.kind || "bundle";
        const inputUrl = validHttps(url);
        return serialized(async () => {
            const resolved = await resolveSource(inputUrl, kind);
            const id = makeId(inputUrl);
            const previous = entries.get(id);
            const item = { id, inputUrl, kind, name: resolved.name, description: resolved.description, url: resolved.url, manifestUrl: resolved.manifestUrl, manifest: resolved.manifest,
                source: resolved.text, enabled: previous ? previous.enabled : false, installedAt: previous ? previous.installedAt : Date.now(), updatedAt: Date.now(), error: null,
                options: options !== null && typeof options === "object" && options.options || previous && previous.options || {} };
            return replace(previous, item);
        });
    }
    // Saves a plugin written on the phone: a new one without `id`, otherwise new code for that one.
    async function write(details) {
        const { id, name, source } = details;
        await initialize();
        if (!String(name || "").trim()) throw new Error("Give the plugin a name");
        if (!String(source || "").trim()) throw new Error("The plugin has no code yet");
        if (utf8Size(source) > MAX_SOURCE) throw new Error("The plugin is too large");
        return serialized(async () => {
            const previous = id ? entries.get(id) : undefined;
            if (id && !(previous && previous.local)) throw new Error("Only plugins written here can be edited");
            // Entries are kept by address, so one that was never downloaded gets an address that leads nowhere.
            const url = previous ? previous.url : `https://korg.invalid/${Date.now()}-${entries.size}.js`;
            const item = { ...previous, id: previous ? previous.id : makeId(url), inputUrl: url, url, kind: "bundle", local: true, name: name.trim().slice(0, 100), description: "Written on this phone", manifestUrl: null,
                manifest: { name: name.trim() }, source, enabled: previous ? previous.enabled : false, installedAt: previous ? previous.installedAt : Date.now(), updatedAt: Date.now(), error: null, options: {} };
            return replace(previous, item);
        });
    }
    const getSource = id => entries.has(id) ? entries.get(id).source : null;
    async function update(id) {
        await initialize();
        return serialized(async () => {
            const previous = entries.get(id);
            if (!previous) throw new Error("Plugin is not installed");
            if (previous.local) throw new Error("This plugin was written here, so there is nothing to update it from");
            const resolved = await resolveSource(previous.inputUrl, previous.kind);
            return replace(previous, { ...previous, ...resolved, source: resolved.text, text: undefined, updatedAt: Date.now(), error: null });
        });
    }
    async function setEnabled(id, enabled) {
        await initialize();
        return serialized(async () => {
            const item = entries.get(id);
            if (!item) throw new Error("Plugin is not installed");
            if (Boolean(enabled) === Boolean(item.enabled) && (!enabled || active.has(id))) return;
            return replace(item, { ...item, enabled: Boolean(enabled), error: null });
        });
    }
    async function remove(id) {
        await initialize();
        return serialized(async () => {
            const item = entries.get(id);
            if (!item) return false;
            const next = new Map(entries);
            next.delete(id);
            try { await persist(next); }
            catch (error) {
                try { await persist(); } catch (saveError) { K.log.error("Could not restore plugin registry after save failure", saveError); }
                throw error;
            }
            try { await stop(item); }
            catch (error) {
                try { await persist(); } catch (saveError) { K.log.error("Could not restore plugin registry", saveError); }
                if (item.enabled) { try { await start(item); } catch (startError) { K.log.error("Could not restart plugin", startError); } }
                throw error;
            }
            entries.delete(id);
            emit();
            return true;
        });
    }
    function getSettings(id) {
        const record = active.get(id);
        if (!record) return null;
        const candidate = record.plugin.settings || record.plugin.Settings;
        return typeof candidate === "function" || candidate && typeof candidate === "object" ? candidate : null;
    }
    function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
    function status() { return { initialized, loading: Boolean(initialization), error: initializationError }; }
    K.plugins = Object.freeze({ initialize, retry: initialize, resume, manage, install, write, getSource, update, setEnabled, remove, list: snapshot, subscribe, status, getSettings, isActive: id => active.has(id) });
})(globalThis.__KORG_INTERNAL__);