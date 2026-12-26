(function (K) {
    "use strict";
    // Korg's own switches. Each names the Discord objects it needs and changes them as they load; while a switch is off its
    // patches stay in place but do nothing, so turning one on or off never needs a restart.
    const KEY = "korg.builtins:state";
    const bridge = globalThis.__KORG_NATIVE__;
    const native = bridge && typeof bridge.storage === "function" ? bridge.storage : null;
    const listeners = new Set();
    const scope = K.patcher.createScope("korg-builtins");
    const parts = {};       // Discord objects found so far, by the names in TARGETS.
    const ownDeletes = new Set();
    const ownRemovals = new Set();
    const versions = new Map();
    const MARK_DELETED = "\n-# Deleted message";
    const MARK_EDITED = "\n-# Before an edit\n";

    const LIST = [
        { group: "Privacy", id: "tracking", name: "Block tracking", description: "Stops Discord from sending its usage tracking, performance numbers and error reports.", on: true },
        { group: "Privacy", id: "typing", name: "Hide typing", description: "Other people don't see when you're typing." },
        { group: "Privacy", id: "cleanLinks", name: "Clean links you send", description: "Removes tracking codes such as utm_source and igsh from links in your messages." },
        { group: "Messages", id: "deleted", name: "Keep deleted messages", description: "Messages other people delete while Discord is open stay in the chat, marked as deleted." },
        { group: "Messages", id: "edited", name: "Show text from before edits", description: "When someone edits a message while Discord is open, the earlier text stays above it." },
        { group: "Messages", id: "quietReplies", name: "Reply without a ping", description: "Replies start with the ping turned off. You can still turn it on for one reply." },
        { group: "Messages", id: "blocked", name: "Hide blocked people's messages", description: "Leaves them out completely, without the \"blocked message\" line. Open the chat again to see the change." },
        { group: "People", id: "othersTyping", name: "Hide who is typing", description: "You don't see when other people are typing." },
        { group: "People", id: "unfriended", name: "Tell me when I lose a friend", description: "Shows a short note when someone stops being your friend while Discord is open." },
        { group: "Feel", id: "trustLinks", name: "Open links without asking", description: "Skips the \"leaving Discord\" question. Links Discord blocks as harmful stay blocked." },
        { group: "Feel", id: "superReactions", name: "No super reaction effects", description: "Super reactions still count, but don't fill the screen." },
        { group: "Feel", id: "vibration", name: "No vibration", description: "Turns off the small taps you feel when you press or swipe in Discord." },
    ];
    let state = {};
    try { state = JSON.parse((native && native("get", KEY)) || "{}") || {}; } catch { state = {}; }
    const isOn = id => {
        if (K.recovery && K.recovery.active) return false;
        const saved = state[id];
        return typeof saved === "boolean" ? saved : Boolean(LIST.find(item => item.id === id).on);
    };

    // ---- What each switch does --------------------------------------------------------------------------------------
    const TRACKING = /^(?:https?:\/\/[^/]+(?:\/api(?:\/v\d+)?)?)?\/(?:science|metrics(?:\/v2)?)(?:[?#]|$)/;
    function quietErrors() {
        try {
            const client = parts.sentry && parts.sentry.getClient();
            if (client) client.getOptions().enabled = !isOn("tracking");
        } catch { /* No reporter running. */ }
    }
    function blockTracking(http) {
        scope.instead("post", http, function (args, original) {
            const request = args[0];
            const url = typeof request === "string" ? request : request && request.url;
            if (!isOn("tracking") || typeof url !== "string" || !TRACKING.test(url)) return original.apply(this, args);
            quietErrors();
            // Discord empties its queue when a report is accepted, so it is told this one was.
            const accepted = { ok: true, status: 204, headers: {}, body: null, text: "" };
            if (typeof args[1] === "function") args[1](accepted);
            return Promise.resolve(accepted);
        });
    }
    const CODES = /^(?:utm_\w+|fbclid|gclid|gbraid|wbraid|dclid|msclkid|yclid|twclid|ttclid|igsh|igshid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|vero_id|oly_anon_id|oly_enc_id|ref_src|ref_url|share_id|si|feature)$/i;
    function cleanLinks(text) {
        return text.replace(/https?:\/\/[^\s<>()]+/gi, found => {
            // The end of a sentence, or of bold text, is not part of the link.
            const link = found.replace(/[.,!?;:*|~"'\]]+$/, "");
            const rest = found.slice(link.length);
            const parts = /^([^?#]*)\?([^#]*)(#.*)?$/.exec(link);
            if (!parts) return found;
            const social = /^https?:\/\/(?:[\w-]+\.)*(?:twitter|x)\.com\//i.test(link);
            const all = parts[2].split("&");
            const kept = all.filter(pair => { const name = pair.split("=")[0]; return !CODES.test(name) && !(social && /^[st]$/.test(name)); });
            if (kept.length === all.length) return found;
            return parts[1] + (kept.length ? `?${kept.join("&")}` : "") + (parts[3] || "") + rest;
        });
    }
    const cleanMessage = message => { if (isOn("cleanLinks") && message && typeof message.content === "string") message.content = cleanLinks(message.content); };
    const known = (channel, id) => { try { return parts.messages && parts.messages.getMessage(channel, id); } catch { return undefined; } };
    const mine = message => { try { const me = parts.users && parts.users.getCurrentUser(); return Boolean(me && message.author && message.author.id === me.id); } catch { return false; } };
    // Turns a deletion into an edit that marks the message. Returns true when the deletion should not happen.
    function keepDeleted(channel, id, guild) {
        if (ownDeletes.delete(id)) return false;
        const message = known(channel, id);
        if (!message || mine(message) || message.state && message.state !== "SENT") return false;
        const content = String(message.content || "");
        // Deleting it again, as "Dismiss message" does, removes it.
        if (content.endsWith(MARK_DELETED)) return false;
        const change = { type: "MESSAGE_UPDATE", korg: true, message: { id, channel_id: channel, guild_id: guild, content: content + MARK_DELETED } };
        Promise.resolve().then(() => parts.dispatcher.dispatch(change)).catch(error => K.log.warn("A deleted message could not be kept", error));
        return true;
    }
    const isBlocked = message => { try { return Boolean(parts.relationships && message.author && parts.relationships.isBlocked(message.author.id)); } catch { return false; } };
    function noteLostFriend({ id, type }) {
        if (ownRemovals.delete(id) || type !== 1 || !isOn("unfriended")) return;
        let user;
        try { user = parts.users && parts.users.getUser(id); } catch { /* Someone Discord has no name for. */ }
        K.vendetta.showToast(`${user && (user.globalName || user.username) || "Someone"} is no longer your friend`);
    }
    function intercept(action) {
        if (!action || action.korg) return false;
        switch (action.type) {
            case "TYPING_START": return isOn("othersTyping");
            case "BURST_REACTION_EFFECT_PLAY": return isOn("superReactions");
            case "CREATE_PENDING_REPLY": if (isOn("quietReplies")) action.shouldMention = false; return false;
            case "RELATIONSHIP_REMOVE": if (action.relationship) noteLostFriend(action.relationship); return false;
            case "MESSAGE_CREATE": return isOn("blocked") && Boolean(action.message) && isBlocked(action.message);
            case "LOAD_MESSAGES_SUCCESS":
                if (isOn("blocked") && Array.isArray(action.messages)) {
                    const left = action.messages.filter(message => !isBlocked(message));
                    // Discord asks for the next page from the oldest message it has, so one must stay. Newest come first.
                    action.messages = left.length ? left : action.messages.slice(-1);
                }
                return false;
        }
        if (action.type === "MESSAGE_DELETE" && isOn("deleted")) return !action.local && keepDeleted(action.channelId, action.id, action.guildId);
        if (action.type === "MESSAGE_DELETE_BULK" && isOn("deleted") && Array.isArray(action.ids)) {
            const left = action.ids.filter(id => !keepDeleted(action.channelId, id, action.guildId));
            if (!left.length) return true;
            action.ids = left;
        }
        if (action.type === "MESSAGE_UPDATE" && isOn("edited") && action.message && typeof action.message.content === "string" && action.message.edited_timestamp) {
            const { id, channel_id: channel, content } = action.message;
            const message = known(channel, id);
            if (!message || mine(message)) return false;
            const before = versions.get(id) || [String(message.content || "")];
            const now = String(message.content || "");
            // It can have changed while this switch was off.
            if (now !== before[before.length - 1] && !now.includes(MARK_EDITED)) before.push(now);
            if (before[before.length - 1] === content) { if (before.length > 1) action.message = { ...action.message, content: before.join(MARK_EDITED) }; return false; }
            before.push(content);
            versions.set(id, before);
            if (versions.size > 500) versions.delete(versions.keys().next().value);
            action.message = { ...action.message, content: before.filter(Boolean).join(MARK_EDITED) };
        }
        return false;
    }

    // ---- Finding Discord's objects ----------------------------------------------------------------------------------
    const has = (value, ...names) => names.every(name => typeof value[name] === "function");
    const store = name => value => has(value, "getName", "addChangeListener") && value.getName.length === 0 && value.getName() === name;
    const TARGETS = {
        http: [value => has(value, "get", "post", "put", "patch", "del"), blockTracking],
        sentry: [value => has(value, "getClient", "getCurrentScope", "captureException"), quietErrors],
        typingActions: [value => has(value, "startTyping", "stopTyping"), value => scope.instead("startTyping", value, function (args, original) { return isOn("typing") ? undefined : original.apply(this, args); })],
        links: [store("MaskedLinkStore"), value => { for (const name of ["isTrustedDomain", "isTrustedProtocol"]) if (has(value, name)) scope.after(name, value, (_args, result) => isOn("trustLinks") ? true : result); }],
        messageActions: [value => has(value, "sendMessage", "editMessage", "deleteMessage"), value => {
            scope.before("sendMessage", value, args => { cleanMessage(args[1]); });
            scope.before("editMessage", value, args => { cleanMessage(args[2]); });
            scope.before("deleteMessage", value, args => { if (isOn("deleted")) ownDeletes.add(args[1]); });
        }],
        messages: [store("MessageStore")],
        users: [store("UserStore")],
        relationships: [store("RelationshipStore")],
        friendActions: [value => has(value, "removeRelationship", "addRelationship"), value => {
            for (const name of ["removeRelationship", "removeFriend", "blockUser"]) if (has(value, name)) scope.before(name, value, args => { ownRemovals.add(args[0]); });
        }],
        vibration: [value => has(value, "triggerHapticFeedback"), value => scope.instead("triggerHapticFeedback", value, function (args, original) { return isOn("vibration") ? undefined : original.apply(this, args); })],
        dispatcher: [value => has(value, "dispatch", "addInterceptor", "subscribe"), value => value.addInterceptor(action => { try { return intercept(action); } catch (error) { K.reportError("A built-in plugin failed", error); return false; } })],
    };
    const NAMES = Object.keys(TARGETS);
    const valueOf = (object, key) => { const property = Object.getOwnPropertyDescriptor(object, key); return property && property.value; };
    function inspect(exports) {
        if (!exports || typeof exports !== "object" || K.metro.claimsEverything(exports)) return;
        // Discord's web requests are offered twice, as the module itself and as its HTTP object.
        for (const candidate of [valueOf(exports, "default"), valueOf(exports, "HTTP"), ["post", "getClient", "triggerHapticFeedback"].some(key => valueOf(exports, key)) ? exports : null]) {
            if (!candidate || typeof candidate !== "object" || candidate !== exports && K.metro.claimsEverything(candidate)) continue;
            for (const name of NAMES) {
                if (parts[name] && name !== "http" || parts[name] === candidate) continue;
                try {
                    if (!TARGETS[name][0](candidate)) continue;
                    parts[name] = candidate;
                    if (TARGETS[name][1]) TARGETS[name][1](candidate);
                } catch (error) { K.reportError(`Built-in plugin setup failed for ${name}`, error); }
            }
        }
    }
    K.metro.subscribe(inspect);

    function set(id, on) {
        if (!LIST.some(item => item.id === id)) throw new Error("Unknown built-in plugin");
        const next = { ...state, [id]: Boolean(on) };
        const failure = native && native("set", KEY, JSON.stringify(next));
        if (failure) throw new Error(String(failure));
        state = next;
        if (id === "tracking") quietErrors();
        for (const listener of listeners) { try { listener(); } catch (error) { K.log.warn("Built-in listener failed", error); } }
    }
    K.builtins = { list: () => LIST.map(item => ({ id: item.id, group: item.group, name: item.name, description: item.description, enabled: isOn(item.id) })), set, cleanLinks,
        found: () => NAMES.filter(name => parts[name]), subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
})(globalThis.__KORG_INTERNAL__);
