// router.ts — a hash router whose entire job is scope automation:
// one scope per route, disposed on navigation.
import { knob } from "./knob.js";
import { scope as makeScope } from "./scope.js";
export function router(routes, options = {}) {
    const { fallback = "/" } = options;
    const current = knob(null, "router:current");
    let active = null;
    let disposed = false;
    const compile = (pattern) => {
        const names = [];
        const rx = new RegExp("^" + pattern.replace(/:[^/]+/g, (m) => { names.push(m.slice(1)); return "([^/]+)"; }) + "$");
        return { rx, names };
    };
    const table = routes.map((r) => ({ ...r, ...compile(r.path) }));
    const navigate = (path) => {
        // Setting the same hash fires no hashchange event — resolve manually.
        if (location.hash.slice(1) === path) {
            resolve();
            return;
        }
        location.hash = path;
    };
    const resolve = () => {
        if (disposed)
            return;
        const hash = location.hash.slice(1) || "/";
        for (const r of table) {
            const m = hash.match(r.rx);
            if (!m)
                continue;
            const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
            // Skip redundant re-mounts: same route, same params.
            const cur = current.get();
            if (cur && cur.path === r.path && deepEqualParams(cur.params, params))
                return;
            active?.scope.dispose();
            const s = makeScope(`route:${r.path}`);
            active = { scope: s };
            current.set({ path: r.path, params });
            r.mount({ params, scope: s, navigate });
            return;
        }
        if (hash !== fallback)
            navigate(fallback);
    };
    window.addEventListener("hashchange", resolve);
    resolve();
    return {
        current,
        navigate,
        dispose() {
            disposed = true;
            window.removeEventListener("hashchange", resolve);
            active?.scope.dispose();
            active = null;
            current.dispose?.();
        },
    };
}
function deepEqualParams(a, b) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length)
        return false;
    return ka.every((k) => a[k] === b[k]);
}
