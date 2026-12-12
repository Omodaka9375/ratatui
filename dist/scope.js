// scope.ts — disposal discipline. One scope per view; wires die with the view.
import { bind as _bind } from './bind.js';
export function scope(label = 'scope') {
    const disposers = new Set();
    let disposed = false;
    const api = {
        label,
        add(disposer) {
            if (disposed) {
                disposer();
                return () => { };
            }
            disposers.add(disposer);
            return disposer;
        },
        bind(sourceOrSources, transform, apply, bindLabel, equality) {
            return api.add(_bind(sourceOrSources, transform, apply, bindLabel, equality));
        },
        own(obj) {
            api.add(() => obj.dispose?.());
            return obj;
        },
        dispose() {
            if (disposed)
                return;
            disposed = true;
            // Run newest-first (most recently created resources usually depend on
            // earlier ones) and never let one throwing disposer skip the rest.
            const list = [...disposers].reverse();
            disposers.clear();
            for (const d of list) {
                try {
                    d();
                }
                catch (e) {
                    console.error(`[RatatUI] disposer failed in scope "${label}"`, e);
                }
            }
        },
    };
    return api;
}
