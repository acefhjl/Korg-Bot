(function (K) {
    "use strict";
    // Icon packs and fonts. Both take effect on the next start: icons are swapped where React Native turns an asset into a
    // picture's address, and fonts by the loader, which has to replace them before any text is drawn.
    const bridge = globalThis.__KORG_NATIVE__;
    const native = bridge && typeof bridge.storage === "function" ? bridge.storage : null;
    const listeners = new Set();
    const ICONS = "korg.icons:selected";
    const FONT = "korg.font:selected";
    const FONT_FILES = "korg.font:files";
    const PACKS = "https://raw.githubusercontent.com/nexpid/ThemesPlus/main/iconpacks/list.json";
    const MAX_FONT = 8 * 1024 * 1024;

    function emit() { for (const listener of listeners) { try { listener(); } catch (error) { K.log.warn("Appearance listener failed", error); } } }
    function save(key, value) {
        if (!native) throw new Error("This build of Korg can't save that");
        const failure = value === null ? native("remove", key, "") : native("set", key, JSON.stringify(value));
        if (failure) throw new Error(String(failure));
    }
    function read(key) { try { return JSON.parse((native && native("get", key)) || "null"); } catch { return null; } }
    async function getJSON(url) {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Download failed (HTTP ${response.status})`);
        return JSON.parse(await response.text());
    }

    // ---- Icon packs -------------------------------------------------------------------------------------------------
    let icons = read(ICONS);
    if (!icons || !Array.isArray(icons.files) || typeof icons.load !== "string") icons = null;
    const shownIcons = icons && !(K.recovery && K.recovery.active) ? icons : null;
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
        if (!pack) { save(ICONS, null); icons = null; emit(); return; }
        const [, repository, branch, folder] = githubFolder(pack.load);
        const { tree } = await getJSON(`https://api.github.com/repos/${repository}/git/trees/${branch}:${folder.split("/").map(encodeURIComponent).join("/")}?recursive=1`);
        const ending = `${pack.suffix}.png`;
        const files = (Array.isArray(tree) ? tree : []).filter(file => file.type === "blob" && file.path.endsWith(ending)).map(file => file.path.slice(0, -ending.length));
        if (!files.length) throw new Error("This icon pack is empty");
        const next = { id: pack.id, name: pack.name, load: pack.load, suffix: pack.suffix, files };
        save(ICONS, next);
        icons = next;
        emit();
    }
    if (shownIcons) {
        const files = new Set(shownIcons.files);
        const transform = resolver => {
            const asset = resolver && resolver.asset;
            if (!asset || asset.type !== "png" || typeof asset.httpServerLocation !== "string") return null;
            const file = `${asset.httpServerLocation.replace(/^\/?assets\//, "")}/${asset.name}`;
            if (!files.has(file)) return null;
            return { __packager_asset: true, uri: `${shownIcons.load}${file.split("/").map(encodeURIComponent).join("/")}${shownIcons.suffix}.png`, width: asset.width, height: asset.height, scale: 1 };
        };
        const stop = K.metro.subscribe(exports => {
            let resolve;
            for (const candidate of [exports, exports && typeof exports === "object" && !K.metro.claimsEverything(exports) ? exports.default : null]) {
                if (typeof candidate === "function" && typeof candidate.addCustomSourceTransformer === "function") resolve = candidate;
            }
            if (!resolve) return;
            resolve.addCustomSourceTransformer(transform);
            Promise.resolve().then(() => stop());
        });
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
    const shownFont = font && !(K.recovery && K.recovery.active) ? font.name : null;
    // The font format Kettu uses: { spec: 1, name, main: { "ggsans-Normal": link } }. Returns null for anything else.
    function parseFont(data) {
        if (!data || data.spec !== 1 || typeof data.name !== "string" || !data.main || typeof data.main !== "object" || Array.isArray(data.main)) return null;
        const main = Object.fromEntries(Object.entries(data.main).filter(([name, url]) => /^[\w-]+$/.test(name) && typeof url === "string" && /^https:\/\//i.test(url)));
        return Object.keys(main).length ? { name: data.name.slice(0, 100), description: String(data.description || "").slice(0, 300), main } : null;
    }
    async function download(url) {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`The font didn't download (HTTP ${response.status})`);
        const blob = await response.blob();
        if (blob.size > MAX_FONT) throw new Error("This font is too large");
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",").pop());
            reader.onerror = () => reject(new Error("The font could not be read"));
            reader.readAsDataURL(blob);
        });
    }
    async function selectFont(next) {
        if (!next) { save(FONT, null); save(FONT_FILES, null); font = null; emit(); return; }
        const urls = Array.from(new Set(Object.values(next.main)));
        const contents = await Promise.all(urls.map(download));
        // The loader reads this once per start: each file one time, and which of Discord's fonts it stands in for.
        save(FONT_FILES, { files: contents, names: Object.fromEntries(Object.entries(next.main).map(([name, url]) => [name, urls.indexOf(url)])) });
        font = { name: next.name };
        save(FONT, font);
        emit();
    }

    K.looks = {
        iconPacks, selectIcons, fonts: () => FONTS, parseFont, selectFont,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        status: () => ({ icons: icons && icons.name, font: font && font.name,
            restartNeeded: !(K.recovery && K.recovery.active) && ((icons && icons.id) !== (shownIcons && shownIcons.id) || (font && font.name) !== shownFont) }),
    };
})(globalThis.__KORG_INTERNAL__);
