// deep-equality.ts — configurable deep equality for knob updates.
// ponytail: O(n) structural comparison; for large graphs consider immer or fast-deep-equal.
/**
 * Deep equality check for primitive values, arrays, and plain objects.
 * Detects circular references and handles them correctly.
 * Does not handle functions, dates, or regexes specially.
 */
export function deepEqual(a, b) {
    const visited = new WeakMap();
    function eq(x, y) {
        if (Object.is(x, y))
            return true;
        if (x == null || y == null)
            return x === y;
        if (typeof x !== typeof y)
            return false;
        // Built-in wrappers and collections: compare by value where it makes sense
        if (x instanceof Date && y instanceof Date) {
            return x.getTime() === y.getTime() && !Number.isNaN(x.getTime());
        }
        if (x instanceof RegExp && y instanceof RegExp) {
            return x.source === y.source && x.flags === y.flags;
        }
        if (x instanceof Map && y instanceof Map) {
            if (x.size !== y.size)
                return false;
            for (const [k, v] of x) {
                // Entry keys are values too — compare them structurally.
                let matched = false;
                for (const [k2, v2] of y) {
                    if (eq(k, k2)) {
                        if (!eq(v, v2))
                            return false;
                        matched = true;
                        break;
                    }
                }
                if (!matched)
                    return false;
            }
            return true;
        }
        if (x instanceof Set && y instanceof Set) {
            if (x.size !== y.size)
                return false;
            outer: for (const v of x) {
                for (const v2 of y) {
                    if (eq(v, v2))
                        continue outer;
                }
                return false;
            }
            return true;
        }
        // Any other non-plain object type (e.g. DOM nodes, functions with state)
        // falls through to the structural check below only if prototypes match.
        if (Array.isArray(x) && Array.isArray(y)) {
            if (visited.has(x) && visited.get(x).has(y))
                return true;
            addVisited(x, y);
            if (x.length !== y.length)
                return false;
            for (let i = 0; i < x.length; i++) {
                if (!eq(x[i], y[i]))
                    return false;
            }
            return true;
        }
        if (typeof x === "object" && typeof y === "object") {
            if (visited.has(x) && visited.get(x).has(y))
                return true;
            addVisited(x, y);
            const aProto = Object.getPrototypeOf(x);
            const bProto = Object.getPrototypeOf(y);
            if (aProto !== bProto && aProto !== null && bProto !== null) {
                return false;
            }
            const keysA = Object.keys(x);
            const keysB = Object.keys(y);
            if (keysA.length !== keysB.length)
                return false;
            for (const key of keysA) {
                if (!Object.prototype.hasOwnProperty.call(y, key))
                    return false;
                if (!eq(x[key], y[key]))
                    return false;
            }
            return true;
        }
        return false;
    }
    function addVisited(x, y) {
        if (!visited.has(x))
            visited.set(x, new WeakSet());
        visited.get(x).add(y);
    }
    return eq(a, b);
}
export function refEqual(a, b) {
    return Object.is(a, b);
}
