(function (K) {
    "use strict";
    // Community lists of plugins and themes, fetched only when someone opens them. Nothing is installed from here without a tap.
    const SOURCES = {
        plugins: "https://raw.githubusercontent.com/Purple-EyeZ/Plugins-List/refs/heads/main/src/plugins-data.json",
        themes: "https://raw.githubusercontent.com/kmmiio99o/theme-marketplace/refs/heads/main/themes.json",
    };
    const ORDER = { working: 0, warning: 1, unknown: 1, broken: 2 };
    const loaded = {};
    const text = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";
    function entry(item) {
        if (!item || typeof item !== "object") return null;
        const url = text(item.installUrl, 2000);
        const name = text(item.name, 100);
        if (!name || !/^https:\/\//i.test(url)) return null;
        const authors = (Array.isArray(item.authors) ? item.authors : []).map(author => text(author && author.name || author, 60)).filter(Boolean).join(", ");
        const status = Object.prototype.hasOwnProperty.call(ORDER, item.status) ? item.status : "unknown";
        return { name, url, authors, status, description: text(item.description, 300), warning: text(item.warningMessage, 300) };
    }
    // Asking again after a failure tries again; a list that arrived is kept until Discord closes.
    function load(kind) {
        if (loaded[kind]) return loaded[kind];
        const request = (async () => {
            const response = await fetch(SOURCES[kind]);
            if (!response.ok) throw new Error(`The list didn't load (HTTP ${response.status})`);
            const list = JSON.parse(await response.text());
            if (!Array.isArray(list)) throw new Error("The list isn't in a form Korg can read");
            const seen = new Set();
            const items = list.map(entry).filter(item => item && !seen.has(item.url) && seen.add(item.url));
            return items.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name));
        })();
        loaded[kind] = request;
        request.catch(() => { delete loaded[kind]; });
        return request;
    }
    function search(items, query) {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        return items.filter(item => { const all = `${item.name} ${item.authors} ${item.description}`.toLowerCase(); return words.every(word => all.includes(word)); });
    }
    K.catalog = { load, search };
})(globalThis.__KORG_INTERNAL__);
