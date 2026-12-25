// Canonical labelling, a restyled port of jinaga-spec's
// `JinagaSpec/Label.lean` through its TypeScript port
// (`ports/typescript/label.ts`, jinaga-spec#114): individualization and
// refinement, its three choices fixed so that every implementation computes
// the same canonical form, number for number. The code is restyled, not
// copied, but behaves identically: it is cross-checked against the reference
// port on jinaga-spec's vectors and on random specifications.
//
//   1. Refinement (`colours`): colour refinement (1-WL). A name's colour
//      becomes its rank among the signatures: its colour, then each edge from
//      it once, its label followed by the colour at its other end, sorted.
//   2. Target cell (`targetCell`): the first smallest cell of two or more, in
//      colour order; when every cell is one name, the one of least colour.
//   3. Leaf order (`fullKey`): the leaf of least key, where a leaf's key is
//      its trace (`tracePre`: for each node from the root, `1` and the node's
//      invariant, `invariant`), then `0`, then the structure's own key.
//
// The search (`search`) tries the names of each target cell in the order of
// the invariant of the node below each (`byInvariant`); it skips a name when
// the best key so far is less than that node's trace (invariant pruning), or
// when the first leaf below it (`firstLeaf`, in that same order) has the key
// of the first leaf below a name searched (automorphism pruning). Neither
// changes the result (`canonicalLeaf_least` in the spec).

/** A key: a list of numbers, compared item by item, a key before every longer one it starts. */
export type Key = number[];

/** Keys compared item by item, a key before every longer one it starts (Lean's `List` order on `Nat`). */
export function compareKeys(a: Key, b: Key): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] !== b[i]) {
            return a[i] - b[i];
        }
    }
    return a.length - b.length;
}

/** Two keys are one key. */
export const keyEq = (a: Key, b: Key): boolean => compareKeys(a, b) === 0;

/** The list, each item's key from `key`: `1` before each, `0` after the last (`listKey`). */
export function listKey<T>(key: (x: T) => Key, xs: T[]): Key {
    const out: Key = [];
    for (const x of xs) {
        out.push(1, ...key(x));
    }
    out.push(0);
    return out;
}

/**
 * A name as its characters' code points, not UTF-16 code units: `for ... of`
 * walks code points, as Lean's `String.toList` does (`nameKey`).
 */
export function nameKey(n: string): Key {
    const out: Key = [];
    for (const c of n) {
        out.push(1, c.codePointAt(0)!);
    }
    out.push(0);
    return out;
}

/** A role: its name, then its predecessor type (`roleKey`). */
export const roleKey = (r: { name: string; predecessorType: string }): Key =>
    [...nameKey(r.name), ...nameKey(r.predecessorType)];

/** The keys, sorted (`sortKeys`). */
export const sortKeys = (ks: Key[]): Key[] => [...ks].sort(compareKeys);

/** Where `x` first is in `xs`, if it is there (`indexIn`). */
export function indexIn(x: string, xs: string[]): number | undefined {
    const i = xs.indexOf(x);
    return i >= 0 ? i : undefined;
}

/** Colours by name; a name the table lacks is `0` (`lookup`). */
type Table = Map<string, number>;
const lookup = (t: Table, x: string): number => t.get(x) ?? 0;

/** A coloured graph (`CGraph`): names, each with a colour, and labelled edges between them. */
export interface CGraph {
    nodes: string[];
    colour: (x: string) => Key;
    edges: [string, Key, string][];
}

/** Each name with its rank by its key: how many of the names have a smaller key (`rankBy`). */
function rankBy(keys: [string, Key][]): Table {
    const t: Table = new Map();
    for (const [x, k] of keys) {
        if (!t.has(x)) {
            t.set(x, keys.filter(([, k2]) => compareKeys(k2, k) < 0).length);
        }
    }
    return t;
}

/** The edges from each name of a graph, which every round of refinement reads. */
export type EdgeTable = Map<string, [Key, string][]>;

/**
 * Each edge from each name, once each (`(G.edges.filter (·.1 == x)).eraseDups`).
 * Individualizing a graph changes its colours and never its edges, so one
 * table serves a graph and all its individualizations: `labelling` builds it
 * once and hands it to every refinement below.
 */
function edgesFrom(G: CGraph): EdgeTable {
    const out: EdgeTable = new Map();
    const seen = new Set<string>();
    for (const e of G.edges) {
        const id = JSON.stringify(e);
        if (seen.has(id)) {
            continue;
        }
        seen.add(id);
        if (!out.has(e[0])) {
            out.set(e[0], []);
        }
        out.get(e[0])!.push([e[1], e[2]]);
    }
    return out;
}

/** What `x` is in a round of refinement under the colours `c` (`CGraph.signature`). */
const signature = (from: EdgeTable, c: Table, x: string): Key =>
    [lookup(c, x), ...listKey((k: Key) => k, sortKeys((from.get(x) ?? []).map(([l, y]) => [...l, lookup(c, y)])))];

/** How many colours the table gives (`colourCount`). */
function colourCount(c: Table): number {
    const values = new Set(c.values());
    let n = 0;
    for (let i = 0; i < c.size; i++) {
        if (values.has(i)) {
            n++;
        }
    }
    return n;
}

/** The refinement (`CGraph.colours`, `CGraph.refineFrom`): ranked colours, refined at most a round for each node. */
function colours(G: CGraph, from: EdgeTable): Table {
    let c = rankBy(G.nodes.map(x => [x, G.colour(x)] as [string, Key]));
    for (let n = G.nodes.length; n > 0; n--) {
        const c2 = rankBy(G.nodes.map(x => [x, signature(from, c, x)] as [string, Key]));
        if (colourCount(c2) <= colourCount(c)) {
            break;
        }
        c = c2;
    }
    return c;
}

/** What the target cell is chosen by, for the cell of `u` among `r` (`cellKey`). */
function cellKey(c: Table, r: string[], u: string): Key {
    const size = r.filter(v => lookup(c, v) === lookup(c, u)).length;
    return size >= 2 ? [0, size, lookup(c, u)] : [1, lookup(c, u)];
}

/** The target cell among the names `r` not yet individualized, coloured `c` (`targetCell`). */
function targetCell(c: Table, r: string[]): string[] {
    const keys = r.map(u => [u, cellKey(c, r, u)] as [string, Key]);
    return keys.filter(([, k]) => keys.every(([, k2]) => compareKeys(k, k2) <= 0)).map(([u]) => u);
}

type Cell = (p: string[], r: string[]) => string[];

/** The best leaf so far, with its key, if any (`Best`). */
type Best = [string[], Key] | undefined;

/**
 * The invariant of a graph under its edge table `from` and its colours `c`.
 * It reads the graph's names and its edges, which individualizing leaves
 * alone, so the graph it is given may be the one `c` individualizes.
 */
function invariantUnder(G: CGraph, from: EdgeTable, c: Table): Key {
    return listKey((k: Key) => listKey((n: number) => [n], k), sortKeys(G.nodes.map(x => signature(from, c, x))));
}

/** The invariant of a node: the sorted signatures of its graph's names under its colours (`CGraph.invariant`). */
export function invariant(G: CGraph): Key {
    const from = edgesFrom(G);
    return invariantUnder(G, from, colours(G, from));
}

/**
 * `G` with the names `p` individualized, in order: the `i`th coloured
 * `[0, i]`, every other name as `G` colours it (`CGraph.individualize`).
 */
const individualize = (G: CGraph, p: string[]): CGraph => ({
    ...G,
    colour: x => {
        const i = indexIn(x, p);
        return i !== undefined ? [0, i] : G.colour(x);
    }
});

/** The target cell and the invariant at a node of the search of a graph (`CGraph.cell`, `CGraph.inv`). */
export interface Labelling {
    cell: Cell;
    inv: (p: string[]) => Key;
}

/**
 * The target cell and the invariant at each node of the search of `G`, each
 * individualization refined at most once (`CGraph.cell`, `CGraph.inv`).
 *
 * The search asks for the same node several times over: `cell` and `inv` at
 * the node `p`, and `inv` again at `p` from the trace, from `byInvariant`, and
 * from the first leaf below a sibling. Each refinement is the costliest step
 * of the procedure, so the colours of each individualization and the invariant
 * they give are computed once and held for as long as this labelling lives,
 * which is one call of `canonicalLeaf`. They are a function of `G` and `p`
 * alone, so a held answer is the answer the search would compute again.
 */
export function labelling(G: CGraph): Labelling {
    const from = edgesFrom(G);
    const refined = new Map<string, Table>();
    const invariants = new Map<string, Key>();
    const at = (p: string[]) => JSON.stringify(p);
    const refine = (p: string[]): Table => {
        const node = at(p);
        let c = refined.get(node);
        if (c === undefined) {
            c = colours(individualize(G, p), from);
            refined.set(node, c);
        }
        return c;
    };
    return {
        cell: (p, r) => targetCell(refine(p), r),
        inv: p => {
            const node = at(p);
            let k = invariants.get(node);
            if (k === undefined) {
                k = invariantUnder(G, from, refine(p));
                invariants.set(node, k);
            }
            return k;
        }
    };
}

/** The trace of the path `p`: for the node at each of its prefixes, `1` and its invariant (`tracePre`). */
function tracePre(inv: (p: string[]) => Key, p: string[]): Key {
    const out: Key = [];
    for (let i = 0; i <= p.length; i++) {
        out.push(1, ...inv(p.slice(0, i)));
    }
    return out;
}

/** The better of the best so far and the leaf `o` of key `k`; the best so far if they tie (`improve`). */
const improve = (b: Best, o: string[], k: Key): Best =>
    b !== undefined && compareKeys(b[1], k) <= 0 ? b : [o, k];

/** The best so far beats every leaf whose key starts with `t` (`beats`). */
const beats = (b: Best, t: Key): boolean => b !== undefined && compareKeys(b[1], t) < 0;

/** The names of a target cell in the order of the invariant each gives the node it individualizes, stably (`byInvariant`). */
const byInvariant = (inv: (p: string[]) => Key, p: string[], cs: string[]): string[] =>
    cs.map(u => [inv([...p, u]), u] as [Key, string])
        .sort((a, b) => compareKeys(a[0], b[0]))
        .map(e => e[1]);

/** The leaf below `p`, the names `r` left, the search reaches first: each time, the first name `byInvariant` gives (`firstLeaf`). */
function firstLeaf(cell: Cell, inv: (p: string[]) => Key, n: number, p: string[], r: string[]): string[] {
    while (n > 0 && r.length > 0) {
        const u = byInvariant(inv, p, cell(p, r))[0];
        if (u === undefined) {
            return p;
        }
        p = [...p, u];
        r = r.filter(x => x !== u);
        n--;
    }
    return p;
}

/**
 * The search below the node `p`, the names `r` left, `t` its trace, `b` the
 * best so far: the best after it (`search`). Each name `u` of the target cell,
 * in the order `byInvariant` gives, is skipped when the best so far beats the
 * trace of the node below it (invariant pruning), or when the first leaf below
 * it has the key of the first leaf below a name searched (automorphism
 * pruning); otherwise the search goes below it.
 */
function search(cell: Cell, inv: (p: string[]) => Key, key: (o: string[]) => Key, n: number, p: string[], r: string[], t: Key, b: Best): Best {
    if (r.length === 0) {
        return improve(b, p, [...t, 0, ...key(p)]);
    }
    if (n === 0) {
        return b;
    }
    const seen: Key[] = [];
    for (const u of byInvariant(inv, p, cell(p, r))) {
        const rest = r.filter(x => x !== u);
        const t2 = [...t, 1, ...inv([...p, u])];
        if (beats(b, t2)) {
            continue;
        }
        const k = key(firstLeaf(cell, inv, n - 1, [...p, u], rest));
        if (seen.some(k2 => compareKeys(k2, k) === 0)) {
            continue;
        }
        b = search(cell, inv, key, n - 1, [...p, u], rest, t2, b);
        seen.push(k);
    }
    return b;
}

/** The canonical leaf: the leaf of least key (`fullKey`) the search finds from nothing individualized (`canonicalLeaf`). */
export const canonicalLeaf = (cell: Cell, inv: (p: string[]) => Key, key: (o: string[]) => Key, domain: string[]): Best =>
    search(cell, inv, key, domain.length, [], domain, tracePre(inv, []), undefined);
