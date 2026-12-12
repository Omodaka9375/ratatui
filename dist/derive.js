// derive.ts — lazy computed knob. Recalculates only when get() is called and sources changed.
// ponytail: Lazy evaluation trades CPU for reduced computation when derived values are rarely read.
import { schedule } from './scheduler.js';
import { reportError } from './errors.js';
export function derive(sources, transform, label = 'derived') {
    const srcs = Array.isArray(sources) ? sources : [sources];
    let cachedValue;
    let dirty = true;
    // compute() returns { ok: false } on transform failure; the value is stale
    // and dirty stays true so the next get() retries.
    const compute = () => {
        if (!dirty)
            return { ok: true, value: cachedValue };
        try {
            const result = transform(...srcs.map((s) => s.get()));
            cachedValue = result;
            dirty = false;
            return { ok: true, value: result };
        }
        catch (e) {
            reportError(e, { label, phase: "derive" });
            console.error(`[RatatUI] Derive compute error [${label}]:`, e);
            dirty = true; // retry on next get() — the failure may be transient
            return { ok: false, value: cachedValue };
        }
    };
    const getValue = () => {
        return compute().value;
    };
    const subs = new Set();
    // Subscribe to sources to mark as dirty and notify subscribers
    const unsubs = srcs.map((s) => s.subscribe(() => {
        dirty = true;
        if (subs.size > 0) {
            const result = compute();
            if (result.ok) {
                for (const fn of subs)
                    schedule(() => fn(result.value));
            }
        }
    }));
    // Initial compute
    compute();
    const api = {
        label,
        get: getValue,
        subscribe: (fn) => {
            subs.add(fn);
            // Immediately call with current value
            fn(getValue());
            return () => subs.delete(fn);
        },
        dispose: () => {
            unsubs.forEach((u) => u());
            subs.clear();
            cachedValue = undefined;
        },
    };
    return api;
}
