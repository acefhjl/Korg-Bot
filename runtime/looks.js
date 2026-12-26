(function (K) {
    "use strict";
    // Icon packs and fonts. Icons are swapped where React Native turns an asset into a picture's address. Fonts take effect
    // on the next start: the loader has to replace them before any text is drawn.
    const bridge = globalThis.__KORG_NATIVE__;
    const native = bridge && typeof bridge.storage === "function" ? bridge.storage : null;
    const listeners = new Set();
    const ICONS = "korg.icons:selected";
    const FONT = "korg.font:selected";
    const FONT_FILES = "korg.font:files";
    const PACKS = "https://raw.githubusercontent.com/nexpid/ThemesPlus/main/iconpacks/list.json";
    const MAX_FONTS = 16 * 1024 * 1024;

    function emit() { for (const listener of listeners) { try { listener(); } catch (error) { K.log.warn("Appearance listener failed", error); } } }
    function save(key, value) {
        if (!native) throw new Error("This build of Korg can't save that");
        const failure = value === null ? native("remove", key, "") : native("set", key, JSON.stringify(value));
        if (failure) throw new Error(String(failure));
    }
    function read(key) { try { return JSON.parse((native && native("get", key)) || "null"); } catch { return null; } }
    async function getJSON(url) {
        return JSON.parse(await K.download(url, response => response.text()));
    }

    // ---- Icon packs -------------------------------------------------------------------------------------------------
    let icons = read(ICONS);
    if (!icons || !Array.isArray(icons.files) || typeof icons.load !== "string") icons = null;
    let attached = false;
    // A pack is a folder of pictures laid out like Discord's own assets. Its file list says which icons it has, so the
    // rest keep Discord's pictures.
    const githubFolder = load => /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+?)\/?$/.exec(load);
    async function iconPacks() {
        const { list } = await getJSON(PACKS);
        return list.filter(pack => pack && typeof pack.id === "string" && typeof pack.load === "string" && githubFolder(pack.load)).map(pack => ({
            id: pack.id, name: String(pack.name).trim(), description: String(pack.description || ""), load: pack.load, suffix: String(pack.suffix || ""),
            authors: (pack.credits && Array.isArray(pack.credits.authors) ? pack.credits.authors : []).map(author => author.name).join(", "),
        }));
    }
    async function selectIcons(pack) {
        if (!pack) { save(ICONS, null); useIcons(null); return; }
        const files = K.iconList(pack.load) || await listFiles(pack);
        if (!files.length) throw new Error("This icon pack is empty");
        const next = { id: pack.id, name: pack.name, load: pack.load, suffix: pack.suffix, files };
        save(ICONS, next);
        useIcons(next);
    }
    function useIcons(next) {
        icons = next;
        fileSet = null;
        swapped = 0;
        loading = "";
        testing = null;
        emit();
    }
    async function listFiles(pack) {
        const [, repository, branch, folder] = githubFolder(pack.load);
        const { tree } = await getJSON(`https://api.github.com/repos/${repository}/git/trees/${branch}:${folder.split("/").map(encodeURIComponent).join("/")}?recursive=1`);
        const ending = `${pack.suffix}.png`;
        return (Array.isArray(tree) ? tree : []).filter(file => file.type === "blob" && file.path.endsWith(ending)).map(file => file.path.slice(0, -ending.length));
    }
    // Pictures are looked up each time they are drawn, so a new choice shows as screens are drawn again.
    let fileSet = null;
    let swapped = 0;
    let loading = "";
    let testing = null;     // The pack the test picture belongs to.
    function transform(resolver) {
        if (!icons || K.recovery && K.recovery.active) return null;
        const asset = resolver && resolver.asset;
        if (!asset || asset.type !== "png" || typeof asset.httpServerLocation !== "string") return null;
        const file = `${asset.httpServerLocation.replace(/^\/?assets\//, "")}/${asset.name}`;
        if (!fileSet) fileSet = new Set(icons.files);
        if (!fileSet.has(file)) return null;
        const uri = `${icons.load}${file.split("/").map(encodeURIComponent).join("/")}${icons.suffix}.png`;
        swapped += 1;
        if (!loading) { loading = "not tried yet"; const pack = testing = icons; Promise.resolve().then(() => tryPicture(uri, pack)); }
        return { uri, width: asset.width, height: asset.height, scale: 1 };
    }
    // Loads one swapped picture on purpose, so the diagnostics can tell a pack that isn't used from one that can't load.
    async function tryPicture(uri, pack) {
        let result;
        try {
            const { Image } = K.metro.common.ReactNative;
            result = await Image.prefetch(uri) ? "loads" : "did not load";
        } catch (error) { result = `failed: ${String(error && error.message || error)}`; }
        if (testing !== pack) return;
        loading = result;
        if (K.reportStatus) K.reportStatus();
    }
    const stop = K.metro.subscribe(exports => {
        let resolve;
        for (const candidate of [exports, exports && typeof exports === "object" && !K.metro.claimsEverything(exports) ? exports.default : null]) {
            if (typeof candidate === "function" && typeof candidate.addCustomSourceTransformer === "function") resolve = candidate;
        }
        if (!resolve || attached) return;
        attached = true;
        resolve.addCustomSourceTransformer(transform);
        Promise.resolve().then(() => stop());
    });
    function describe() {
        if (!icons) return "Icons: Discord's own";
        return `Icons: ${icons.name}, ${icons.files.length} pictures; ${attached ? swapped ? "in use" : "none drawn yet" : "Discord's picture lookup not found"}; test picture ${loading || "not tried yet"}`;
    }

    // ---- Fonts ------------------------------------------------------------------------------------------------------
    // Discord's fonts by name, with the matching weights of a usual font family; nearest weights stand in for missing ones.
    const WEIGHTS = [["Normal", "Regular"], ["Medium", "Medium"], ["Semibold", "SemiBold"], ["Bold", "Bold"], ["ExtraBold", "ExtraBold"]];
    const google = (folder, file, replace = {}) => Object.fromEntries(WEIGHTS.flatMap(([ours, theirs]) => {
        const weight = replace[theirs] || theirs;
        const address = name => `https://raw.githubusercontent.com/google/fonts/main/ofl/${folder}/${file}-${name}.ttf`;
        return [[`ggsans-${ours}`, address(weight)], [`ggsans-${ours}Italic`, address(weight === "Regular" ? "Italic" : `${weight}Italic`)]];
    }));
    const few = { Medium: "Regular", SemiBold: "Bold", ExtraBold: "Bold" };
    const FONTS = [
        { name: "Poppins", description: "Round and geometric", main: google("poppins", "Poppins") },
        { name: "Fira Sans", description: "Clear at small sizes", main: google("firasans", "FiraSans") },
        { name: "Lato", description: "Soft and neutral", main: google("lato", "Lato") },
        { name: "Atkinson Hyperlegible", description: "Made for people with low vision", main: google("atkinsonhyperlegible", "AtkinsonHyperlegible", few) },
        { name: "Comic Neue", description: "A tidier Comic Sans", main: google("comicneue", "ComicNeue", few) },
        { name: "IBM Plex Mono", description: "Every letter the same width", main: google("ibmplexmono", "IBMPlexMono", { ExtraBold: "Bold" }) },
    ];
    let font = read(FONT);
    if (!font || typeof font.name !== "string") font = null;
    const fontVersion = () => font ? `${font.name} ${font.savedAt}` : null;
    const shownFont = K.recovery && K.recovery.active ? null : fontVersion();
    // The font format Kettu uses: { spec: 1, name, main: { "ggsans-Normal": link } }. Returns null for anything else.
    function parseFont(data) {
        if (!data || data.spec !== 1 || typeof data.name !== "string" || !data.main || typeof data.main !== "object" || Array.isArray(data.main)) return null;
        const main = Object.fromEntries(Object.entries(data.main).filter(([name, url]) => /^[\w-]+$/.test(name) && typeof url === "string" && /^https:\/\//i.test(url)));
        return Object.keys(main).length ? { name: data.name.slice(0, 100), description: String(data.description || "").slice(0, 300), main } : null;
    }
    async function download(url, left) {
        const check = size => { if (size > left) throw new Error("This font is too large"); };
        const blob = await K.download(url, response => {
            check(Number(response.headers && response.headers.get("content-length")) || 0);
            return response.blob();
        }, 60);
        // The text made from it takes a third more memory than the file.
        check(blob.size);
        const content = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",").pop());
            reader.onerror = () => reject(new Error("The font could not be read"));
            reader.readAsDataURL(blob);
        });
        return { content, size: blob.size };
    }
    // The files and the name are two values. If the second can't be saved, the first goes back to what it was.
    function saveFont(files, chosen) {
        const before = read(FONT_FILES);
        save(FONT_FILES, files);
        try { save(FONT, chosen); }
        catch (error) {
            try { save(FONT_FILES, before); } catch (undo) { K.log.error("The earlier font could not be put back", undo); }
            throw error;
        }
        font = chosen;
        emit();
    }
    async function selectFont(next) {
        if (!next) { saveFont(null, null); return; }
        const urls = Array.from(new Set(Object.values(next.main)));
        const contents = [];
        let size = 0;
        // One at a time, so a font with many large files is refused before it fills the phone's memory.
        for (const url of urls) {
            const file = await download(url, MAX_FONTS - size);
            size += file.size;
            contents.push(file.content);
        }
        // The loader reads this once per start: each file one time, and which of Discord's fonts it stands in for.
        saveFont({ files: contents, names: Object.fromEntries(Object.entries(next.main).map(([name, url]) => [name, urls.indexOf(url)])) }, { name: next.name, savedAt: Date.now() });
    }

    K.looks = {
        iconPacks, selectIcons, describe, fonts: () => FONTS, parseFont, selectFont,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        status: () => ({ icons: icons && icons.name, font: font && font.name,
            restartNeeded: !(K.recovery && K.recovery.active) && fontVersion() !== shownFont }),
    };
})(globalThis.__KORG_INTERNAL__);
