// list.ts — keyed list binding. The RatatUI model: a row is rendered ONCE;
// after that, only the wires inside it fire.

import { bind } from "./bind.js";
import { knob } from "./knob.js";
import { scope as makeScope } from "./scope.js";
import type { Knob } from "./types.js";

let autoId = 0;

interface Row<T> {
  el: Element;
  itemKnob: Knob<T>;
  rowScope: ReturnType<typeof makeScope>;
}

export function list<T>(
  container: HTMLElement,
  source: Knob<T[]>,
  render: (item: Knob<T>, rowScope: ReturnType<typeof makeScope>) => Element,
  options: { key?: (item: T, index: number) => string | number; label?: string } = {}
): () => void {
  // Default key: items with an `id` use it; primitives use their own value;
  // id-less objects fall back to the index — pass an explicit `key` for those,
  // because index keys shift on delete/reorder and reuse the wrong row.
  const defaultKey = (item: any, i: number): string | number => {
    if (item && typeof item === "object") {
      if (item.id !== undefined) return item.id;
      return i;
    }
    return item ?? i;
  };

  const {
    key = defaultKey,
    label = `list#${++autoId}`,
  } = options;

  let rows = new Map<string | number, Row<T>>();

  const reconcile = (items: T[]) => {
    const nextRows = new Map<string | number, Row<T>>();

    items.forEach((item, i) => {
      const k = key(item, i);
      if (nextRows.has(k)) {
        console.warn(`[RatatUI] duplicate key "${k}" in ${label} — skipping later item.`);
        return;
      }
      let row = rows.get(k);
      if (row) {
        row.itemKnob.set(item);
      } else {
        const rowScope = makeScope(`${label}:row:${k}`);
        const itemKnob = rowScope.own(knob(item, `${label}:item:${k}`));
        const el = render(itemKnob, rowScope);
        row = { el, itemKnob, rowScope };
      }
      nextRows.set(k, row);
    });

    for (const [k, row] of rows) {
      if (!nextRows.has(k)) {
        row.rowScope.dispose();
        row.el.remove();
      }
    }

    let ref = container.firstChild;
    for (const [, row] of nextRows) {
      if (row.el === ref) {
        ref = ref.nextSibling;
      } else {
        container.insertBefore(row.el, ref);
      }
    }

    rows = nextRows;
  };

  const disposeBind = bind([source], (v) => v, reconcile, label);

  return () => {
    disposeBind();
    rows.forEach((row) => { row.rowScope.dispose(); row.el.remove(); });
    rows.clear();
  };
}
