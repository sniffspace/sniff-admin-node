// Page builder P2.1c (owner's go, 9 December 2026), design 12.5 and P6.2: what changed between two versions.
// A page of blocks is compared block by block. Blocks are matched by their id wherever they sit, so a block put
// in or taken out never makes the blocks after it look moved. A block is "moved" when it now sits in another
// parent, or when it left the order the blocks around it keep: among the blocks that stayed in one parent, the
// longest run still in their old order stays, and only the rest are moved (the fewest moves that explain the
// new order). A block is "changed" when anything of its own changed (its type, version, settings, style or
// device choices; never the blocks inside it, which are compared on their own), and each changed field is
// named, down to an item in a list. A screen's words and a component's definition are compared field by field.
// Only what changed is listed, never the content itself: the admin reads each version whole on its own route.
// The list stops at 1,000 changes and 50 fields a block, and says so; the counts always cover everything.
const MAX_CHANGES = 1000;
const MAX_FIELDS = 50;
// Stored content is checked to 12 levels of blocks, and fields are shallow; past this depth values are compared whole.
const MAX_FIELD_DEPTH = 64;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// Read from the object itself only: a name such as "__proto__" or "constructor" must never reach a prototype.
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const pathOf = (prefix, key) => (NAME.test(key) ? (prefix ? `${prefix}.${key}` : key) : `${prefix}[${JSON.stringify(key)}]`);

/**
 * Walks two values side by side and reports every place where they differ.
 *
 * @param {*} a - The earlier value (undefined when it was not there).
 * @param {*} b - The later value (undefined when it is not there).
 * @param {string} path - Where these values sit, as the admin reads it ("props.items[1].href").
 * @param {number} depth - How deep the walk is.
 * @param {(path: string, what: string) => void} sink - Told each difference: "added", "removed" or "changed".
 * @returns {void}
 */
function walkFields(a, b, path, depth, sink) {
  if (a === undefined && b === undefined) return;
  if (a === undefined) return sink(path, "added");
  if (b === undefined) return sink(path, "removed");
  if (depth < MAX_FIELD_DEPTH && isObject(a) && isObject(b)) {
    // Sorted, so the same two versions always give the same list.
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walkFields(own(a, key), own(b, key), pathOf(path, key), depth + 1, sink);
    return;
  }
  if (depth < MAX_FIELD_DEPTH && Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) walkFields(i < a.length ? a[i] : undefined, i < b.length ? b[i] : undefined, `${path}[${i}]`, depth + 1, sink);
    return;
  }
  if (a === b) return;
  if (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b)) return;
  sink(path, "changed");
}

/**
 * Every section and block of a page, by the key it is matched on, in page order.
 *
 * @param {*} content - The page, `{ sections: [...] }`; anything else holds no blocks.
 * @returns {{nodes: Map<string, object>, order: string[]}} Each block's id, type, parent, place and path.
 */
function flatten(content) {
  const nodes = new Map();
  const order = [];
  const visit = (list, parent, prefix) => {
    if (!Array.isArray(list)) return;
    list.forEach((value, index) => {
      const path = `${prefix}[${index}]`;
      const id = isObject(value) && typeof own(value, "id") === "string" && value.id !== "" ? value.id : null;
      // Matched by id; a block with no id, or with an id already taken, is matched by its place instead.
      const key = id !== null && !nodes.has(`#${id}`) ? `#${id}` : `@${path}`;
      const type = isObject(value) && typeof own(value, "type") === "string" ? value.type : null;
      nodes.set(key, { id, type, parent, index, path, value });
      order.push(key);
      if (isObject(value)) visit(own(value, "blocks"), key, `${path}.blocks`);
    });
  };
  visit(isObject(content) ? own(content, "sections") : undefined, null, "sections");
  return { nodes, order };
}

/**
 * The places of one longest strictly rising run in a list of numbers.
 *
 * @param {number[]} values - The old places of the blocks that stayed in one parent, in their new order.
 * @returns {Set<number>} The positions in `values` that keep their order.
 */
function longestRising(values) {
  const tails = [];
  const previous = new Array(values.length).fill(-1);
  for (let i = 0; i < values.length; i += 1) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]] < values[i]) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[i] = tails[low - 1];
    tails[low] = i;
  }
  const keep = new Set();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i !== -1; i = previous[i]) keep.add(i);
  return keep;
}

/**
 * What belongs to a block itself: everything but its id and the blocks inside it.
 *
 * @param {*} value - The block.
 * @returns {*} Its own parts (the value itself when it is not an object).
 */
function ownOf(value) {
  if (!isObject(value)) return value;
  // No prototype: a field called "__proto__" is kept as a field like any other, not taken as the copy's prototype.
  const parts = Object.create(null);
  for (const key of Object.keys(value)) if (key !== "id" && key !== "blocks") parts[key] = value[key];
  return parts;
}

/**
 * Compares two pages of blocks.
 *
 * @param {*} from - The earlier page.
 * @param {*} to - The later page.
 * @returns {{mode: string, summary: object, changes: object[], more: boolean}} The counts and the changes,
 *   in the later page's order, then the removed blocks in the earlier page's order.
 */
function compareBlocks(from, to) {
  const a = flatten(from);
  const b = flatten(to);
  const moved = new Set();
  const stayed = new Map();
  for (const key of b.order) {
    const earlier = a.nodes.get(key);
    if (!earlier) continue;
    if (earlier.parent !== b.nodes.get(key).parent) moved.add(key);
    else if (stayed.has(earlier.parent)) stayed.get(earlier.parent).push(key);
    else stayed.set(earlier.parent, [key]);
  }
  for (const keys of stayed.values()) {
    const keep = longestRising(keys.map((key) => a.nodes.get(key).index));
    keys.forEach((key, i) => {
      if (!keep.has(i)) moved.add(key);
    });
  }
  const summary = { added: 0, removed: 0, changed: 0, moved: 0, unchanged: 0 };
  const changes = [];
  let more = false;
  const list = (item) => {
    if (changes.length < MAX_CHANGES) changes.push(item);
    else more = true;
  };
  for (const key of b.order) {
    const later = b.nodes.get(key);
    const earlier = a.nodes.get(key);
    if (!earlier) {
      summary.added += 1;
      list({ id: later.id, type: later.type, what: ["added"], path_from: null, path_to: later.path, fields: [], fields_more: false });
      continue;
    }
    const fields = [];
    let fieldsMore = false;
    walkFields(ownOf(earlier.value), ownOf(later.value), "", 0, (path, what) => {
      if (fields.length < MAX_FIELDS) fields.push({ path, what });
      else fieldsMore = true;
    });
    const what = [];
    if (fields.length) what.push("changed");
    if (moved.has(key)) what.push("moved");
    if (!what.length) {
      summary.unchanged += 1;
      continue;
    }
    if (fields.length) summary.changed += 1;
    if (moved.has(key)) summary.moved += 1;
    list({ id: later.id, type: later.type, what, path_from: earlier.path, path_to: later.path, fields, fields_more: fieldsMore });
  }
  for (const key of a.order) {
    if (b.nodes.has(key)) continue;
    const earlier = a.nodes.get(key);
    summary.removed += 1;
    list({ id: earlier.id, type: earlier.type, what: ["removed"], path_from: earlier.path, path_to: null, fields: [], fields_more: false });
  }
  return { mode: "blocks", summary, changes, more };
}

/**
 * Compares two versions of anything not made of blocks (a screen's words, a component's definition).
 *
 * @param {*} from - The earlier content.
 * @param {*} to - The later content.
 * @returns {{mode: string, summary: object, changes: object[], more: boolean}} The counts and the changed fields.
 */
function compareFields(from, to) {
  const summary = { added: 0, removed: 0, changed: 0 };
  const changes = [];
  let more = false;
  walkFields(from, to, "", 0, (path, what) => {
    summary[what] += 1;
    if (changes.length < MAX_CHANGES) changes.push({ path, what });
    else more = true;
  });
  return { mode: "fields", summary, changes, more };
}

/**
 * Compares two versions of one entry.
 *
 * @param {string} mode - "blocks" for a page, a header or footer, a Saved section or a template; anything
 *   else is compared field by field.
 * @param {*} from - The earlier content, parsed.
 * @param {*} to - The later content, parsed.
 * @returns {{mode: string, summary: object, changes: object[], more: boolean}} What changed.
 */
const compareContent = (mode, from, to) => (mode === "blocks" ? compareBlocks(from, to) : compareFields(from, to));

module.exports = { MAX_CHANGES, MAX_FIELDS, compareContent };
