(function (K) {
    "use strict";
    const methods = new WeakMap();
    let sequence = 0;

    function methodRecord(object, key) {
        let entries = methods.get(object);
        if (!entries) methods.set(object, entries = new Map());
        let record = entries.get(key);
        if (!record) {
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            const original = object[key];
            if (typeof original !== "function") throw new TypeError("Cannot patch a non-function method");
            record = { object, key, descriptor, original, patches: [] };
            entries.set(key, record);
        }
        return record;
    }
    // Patched components keep displayName and other statics so name lookups still find them.
    function copyStatics(from, to) {
        for (const key of Reflect.ownKeys(from)) {
            if (key === "name" || key === "length" || key === "prototype" || key === "caller" || key === "arguments") continue;
            try { Object.defineProperty(to, key, Object.getOwnPropertyDescriptor(from, key)); } catch { /* A fixed property stays as the wrapper defined it. */ }
        }
    }
    // A broken add-on must not break the Discord function it patched. Its error is recorded once per patch.
    function report(patch, error) {
        if (patch.reported) return;
        patch.reported = true;
        if (typeof K.reportError === "function") K.reportError(`Patch on ${String(patch.record.key)} by ${patch.owner}`, error);
    }
    function guarded(patch, callback) {
        try { return callback(); } catch (error) { report(patch, error); return undefined; }
    }
    // One layer of the patch chain. This must be a function, not loop-body code: Hermes shares one binding
    // across loop iterations, so closures made directly in the loop would all see the last patch.
    function layer(patch, next) {
        return function (...incoming) {
            const receiver = this;
            // A reference captured before unpatch() must stop running the callback.
            if (!patch.active) return next.apply(receiver, incoming);
            let args = incoming;
            if (patch.type === "before") {
                const replacement = guarded(patch, () => patch.callback.call(receiver, args, receiver));
                if (Array.isArray(replacement)) args = replacement;
                return next.apply(receiver, args);
            }
            if (patch.type === "instead") {
                let called = false;
                let hostError;
                let value;
                const original = (...replacementArgs) => {
                    called = true;
                    hostError = undefined;
                    try { value = next.apply(receiver, replacementArgs); } catch (error) { hostError = { error }; throw error; }
                    return value;
                };
                try { return patch.callback.call(receiver, args, original, receiver); }
                catch (error) {
                    // The original's own errors pass through; a broken patch falls back to stock behavior.
                    if (hostError && hostError.error === error) throw error;
                    report(patch, error);
                    if (hostError) throw hostError.error;
                    return called ? value : next.apply(receiver, args);
                }
            }
            const result = next.apply(receiver, args);
            const replacement = guarded(patch, () => patch.callback.call(receiver, args, result, receiver));
            return replacement === undefined ? result : replacement;
        };
    }
    function rebuild(record) {
        const active = record.patches.filter(item => item.active).sort((a, b) => a.order - b.order);
        let wrapped = record.original;
        for (const patch of active) wrapped = layer(patch, wrapped);
        if (!active.length) {
            if (record.descriptor) Object.defineProperty(record.object, record.key, record.descriptor);
            // The method was inherited: drop our own copy instead of shadowing the prototype forever.
            else Reflect.deleteProperty(record.object, record.key);
            const entries = methods.get(record.object);
            entries.delete(record.key);
            if (!entries.size) methods.delete(record.object);
            return;
        }
        copyStatics(record.original, wrapped);
        if (record.descriptor && "value" in record.descriptor) {
            Object.defineProperty(record.object, record.key, { ...record.descriptor, value: wrapped });
        } else {
            Object.defineProperty(record.object, record.key, { configurable: true, enumerable: record.descriptor ? record.descriptor.enumerable : true, writable: true, value: wrapped });
        }
    }
    function createScope(owner) {
        const owned = new Set();
        function add(type, method, object, callback) {
            if (!object || typeof callback !== "function") throw new TypeError("A patch needs a target and callback");
            const record = methodRecord(object, method);
            const patch = { type, callback, owner: scope.owner, active: true, order: sequence++, record };
            record.patches.push(patch);
            owned.add(patch);
            try { rebuild(record); }
            catch (error) {
                // The property could not be redefined (for example it is non-configurable): leave no ghost patch behind.
                record.patches.splice(record.patches.indexOf(patch), 1);
                owned.delete(patch);
                if (!record.patches.length) {
                    const entries = methods.get(object);
                    if (entries) { entries.delete(method); if (!entries.size) methods.delete(object); }
                }
                throw error;
            }
            return function unpatch() {
                if (!patch.active) return;
                patch.active = false;
                owned.delete(patch);
                rebuild(record);
            };
        }
        const scope = { owner: String(owner || "anonymous") };
        // A helper per type: see layer() for why the closure cannot be created inside the loop.
        function patchMethod(type) { return (method, object, callback) => add(type, method, object, callback); }
        for (const type of ["before", "after", "instead"]) scope[type] = patchMethod(type);
        scope.unpatchAll = () => {
            let failure;
            for (const patch of Array.from(owned)) {
                patch.active = false;
                owned.delete(patch);
                // One failed restore must not leave the remaining patches installed.
                try { rebuild(patch.record); } catch (error) { if (failure === undefined) failure = { error }; }
            }
            if (failure) throw failure.error;
        };
        return scope;
    }
    K.patcher = { createScope };
})(globalThis.__KORG_INTERNAL__);