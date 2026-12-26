#!/usr/bin/env python3
"""Writes runtime/icon-lists.js: which of Discord's pictures each known icon pack has.

usage: make-icon-lists.py <Discord.app/assets> <pack address>=<unpacked pack folder>[=<suffix>] ...
"""
import json, os, re, sys

assets, packs = sys.argv[1], [item.split("=") for item in sys.argv[2:]]
def pictures(root, suffix=""):
    for folder, _, files in os.walk(root):
        for name in files:
            if name.endswith(suffix + ".png"):
                yield os.path.relpath(os.path.join(folder, name), root).replace(os.sep, "/")[:-len(suffix + ".png")]
own = {re.sub(r"(@[\d.]+x)?(~[a-z]+)?$", "", path) for path in pictures(assets)}
have = [own & set(pictures(pack[1], pack[2] if len(pack) > 2 else "")) for pack in packs]
folders = {}
for path in sorted(own):
    mask = sum(1 << index for index, files in enumerate(have) if path in files)
    if mask:
        folder, name = path.rsplit("/", 1)
        folders.setdefault(folder, []).append(f"{name}:{mask:x}")
with open(os.path.join(os.path.dirname(__file__), "..", "runtime", "icon-lists.js"), "w") as out:
    out.write('(function (K) {\n    "use strict";\n    // Made by scripts/make-icon-lists.py for Discord 353. GitHub answers only a few file-list requests an hour from one\n'
        '    // address, and phones on mobile data share theirs, so Korg knows these packs by heart. Each name is followed by the\n    // packs that have it, one bit per pack.\n')
    out.write("    const PACKS = " + json.dumps([pack[0] for pack in packs], indent=8).replace("\n]", "\n    ]") + ";\n    const FOLDERS = {\n")
    for folder, names in folders.items():
        out.write(f"        {json.dumps(folder)}: {json.dumps(' '.join(names))},\n")
    out.write('''    };
    // The files a pack has, or null for a pack that is not known here.
    K.iconList = load => {
        const pack = PACKS.indexOf(load);
        if (pack < 0) return null;
        return Object.keys(FOLDERS).flatMap(folder => FOLDERS[folder].split(" ").map(item => item.split(":")).filter(([, packs]) => parseInt(packs, 16) >> pack & 1).map(([name]) => `${folder}/${name}`));
    };
})(globalThis.__KORG_INTERNAL__);
''')
print([len(files) for files in have])
