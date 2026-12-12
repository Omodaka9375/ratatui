// scheduler.ts — deduplicating microtask scheduler with cycle detection and batching.
// Solves the diamond problem: a job scheduled N times in one tick runs once.
// Detects binding cycles via recursion depth tracking.
import { reportError } from './errors.js';
const queue = new Set();
const queued = new Map();
let scheduled = false;
// Exported for testing/debugging — tracks bindings currently executing
export const activeBindings = new Set();
const MAX_RECURSION_DEPTH = 100;
const chainDepth = new Map();
export function schedule(job, binding) {
    // Deduplicate: the same job (same binding) scheduled N times in one tick runs once.
    if (queued.has(job))
        return;
    const entry = { job, binding: binding ?? undefined };
    queued.set(job, entry);
    queue.add(entry);
    if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
    }
}
function flush() {
    let passes = 0;
    try {
        while (queue.size) {
            if (++passes > 1000) {
                queue.clear();
                queued.clear();
                // Not thrown: an escape here would be an uncaught error in a
                // microtask that the host page cannot catch.
                reportError(new Error("[RatatUI] 1000 flush passes — likely a binding cycle."), { label: "scheduler", phase: "scheduler" });
                return;
            }
            const jobs = [...queue];
            queue.clear();
            for (const { job, binding } of jobs) {
                queued.delete(job);
                const chainKey = binding ?? '__anon__';
                const depth = (chainDepth.get(chainKey) ?? 0) + 1;
                chainDepth.set(chainKey, depth);
                if (depth > MAX_RECURSION_DEPTH) {
                    if (binding) {
                        reportError(new Error(`binding cycle: ${binding.label}`), { label: binding.label, phase: "scheduler" });
                        console.error(`[RatatUI] Possible binding cycle detected [${binding.label}]. ` +
                            `Recursion depth exceeded ${MAX_RECURSION_DEPTH}. Skipping to prevent infinite loop.`);
                    }
                    chainDepth.set(chainKey, 0);
                    continue;
                }
                // Track active binding for debugging/testing
                if (binding)
                    activeBindings.add(binding);
                try {
                    job();
                }
                catch (e) {
                    reportError(e, { label: binding?.label ?? 'anon', phase: "scheduler" });
                    console.error('[RatatUI] Job execution error:', e);
                }
                finally {
                    if (binding)
                        activeBindings.delete(binding);
                    chainDepth.set(chainKey, (chainDepth.get(chainKey) ?? 1) - 1);
                }
            }
        }
    }
    finally {
        scheduled = false;
        chainDepth.clear();
        queued.clear();
    }
}
export function flushSync() { flush(); }
/**
 * batch(fn) — Group multiple knob.set() calls into a single microtask tick.
 * All scheduled updates inside the callback will be flushed together.
 */
export function batch(fn) {
    fn();
    flushSync();
}
