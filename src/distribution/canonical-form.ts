// Canonical forms, a restyled port of jinaga-spec's
// `JinagaSpec/Canonical.lean` through its TypeScript port
// (`ports/typescript/canonical.ts`, jinaga-spec#88, #114). The code is
// restyled, not copied, but behaves identically: it is cross-checked against
// the reference port on jinaga-spec's vectors and on random specifications.
// `prepare` and `correspondencesOf` add only caching and a prefilter that
// refuses no pair the reference relates.
//
// Two specifications are equivalent when they have the same canonical form:
// the same facts, related by the same path conditions, with the same givens
// and the same facts in the tuple, whatever their labels are called, in
// whatever order their matches and conditions are written, and whether an
// alias is written as a separate label or merged by hand. The distribution
// engine compares a reader's feed with a rule's feed by this relation. It
// replaces the comparison of skeletons, which numbered facts in walk order
// (#362), dropped an identity (#478), tried every assignment of givens of a
// type (#477), ignored the tuple, and flattened conditions into matches.
//
// A level is a list of matches: the specification's own, or those of one
// existential condition, inside the labels of the levels around it (`outer`).
// Its form merges the facts its equalities (`x = y`) join, unless a class
// joins two outer labels or two types; records the level's facts (`nodes`),
// the outer facts an unknown was merged into (`typed`), the path conditions
// between the facts (`edges`), and the forms of its existential conditions.
// The correspondences of two specifications are the bijections of their used
// givens under which the two forms have one canonical key (`canon`, the
// procedure of ./canonical-label.ts), each taken inside its givens in the
// bijection's order. The spec proves that these are exactly the bijections
// under which some bijection of the nodes relates the forms
// (`mem_correspondences`).

import { usedGivens } from "../specification/inverse-candidates";
import { Condition, Label, Match, PathCondition, Role, Specification } from "../specification/specification";
import { CGraph, Key, canonicalLeaf, compareKeys, indexIn, keyEq, labelling, listKey, nameKey, roleKey, sortKeys } from "./canonical-label";

/** Pairs of labels: the first of each from one specification, the second from the other. */
export type Pairs = [string, string][];

type Edge = [string, PathCondition];

/** The canonical form of a level (`Form`). */
export interface Form {
    exists: boolean;
    nodes: Label[];
    typed: Label[];
    edges: Edge[];
    conds: Form[];
}

const labelEq = (a: Label, b: Label) => a.name === b.name && a.type === b.type;
const rolesEq = (a: Role[], b: Role[]) =>
    a.length === b.length && a.every((r, i) => r.name === b[i].name && r.predecessorType === b[i].predecessorType);
const edgeEq = (a: Edge, b: Edge) => a[0] === b[0] && a[1].labelRight === b[1].labelRight &&
    rolesEq(a[1].rolesLeft, b[1].rolesLeft) && rolesEq(a[1].rolesRight, b[1].rolesRight);

/** `List.eraseDups`: the first of each run of equal items. */
function eraseDups<T>(xs: T[], eq: (a: T, b: T) => boolean): T[] {
    const out: T[] = [];
    for (const x of xs) {
        if (!out.some(y => eq(x, y))) {
            out.push(x);
        }
    }
    return out;
}

const nodup = (xs: string[]) => new Set(xs).size === xs.length;

/* ---------------- Merging ---------------- */

/** The equalities the level's matches state: `x = y`, a path condition on the unknown `x` with no roles. */
const equalities = (ms: Match[]): Pairs =>
    ms.flatMap(m => m.conditions.flatMap(c => c.type === "path" && c.rolesLeft.length === 0 && c.rolesRight.length === 0
        ? [[m.unknown.name, c.labelRight] as [string, string]] : []));

/** One step of the closure: the labels and every label an equality joins to one of them. */
const linked = (eqs: Pairs, xs: string[]): string[] =>
    [...xs, ...eqs.flatMap(([a, b]) => xs.includes(a) ? [b] : xs.includes(b) ? [a] : [])];

/** The labels the equalities join to `x`: one step for each equality, and one more. */
function closure(eqs: Pairs, x: string): string[] {
    let xs = [x];
    for (let i = 0; i < eqs.length + 1; i++) {
        xs = linked(eqs, xs);
    }
    return xs;
}

/**
 * The label the level merges its unknown `x` into: the one outer label of its
 * class, or else its first unknown, if the class has one type and at most one
 * outer label; otherwise `x` itself (`mergeTarget`).
 */
function mergeTarget(outer: Label[], locals: Label[], eqs: Pairs, x: string): string {
    const c = closure(eqs, x);
    const os = outer.filter(l => c.includes(l.name));
    const ls = locals.filter(l => c.includes(l.name));
    if (ls.length === 0) {
        return x;
    }
    const l = ls[0];
    return [...os, ...ls].every(o => o.type === l.type) && os.length <= 1 ? (os.length > 0 ? os[0].name : l.name) : x;
}

/** A path condition with no roles between a fact and itself (`Edge.trivial`). */
const trivial = (e: Edge) => e[1].rolesLeft.length === 0 && e[1].rolesRight.length === 0 && e[0] === e[1].labelRight;

/** `z` is one of the level's unknowns (`isLocalIn`). */
const isLocalIn = (ms: Match[], z: string) => ms.some(m => m.unknown.name === z);

/** The label the level merges each of its unknowns into (`levelTarget`). */
const levelTarget = (outer: Label[], ms: Match[], x: string) =>
    mergeTarget(outer, ms.map(m => m.unknown), equalities(ms), x);

/** The fact a label stands for, inside the level (`levelRep`). */
function levelRep(rep: (n: string) => string, outer: Label[], ms: Match[], z: string): string {
    if (!isLocalIn(ms, z)) {
        return rep(z);
    }
    const t = levelTarget(outer, ms, z);
    return isLocalIn(ms, t) ? t : rep(t);
}

/** Each unknown as the fact it stands for, with its type: merged into an unknown (`nodes`), or into an outer label. */
const levelFacts = (rep: (n: string) => string, outer: Label[], ms: Match[], nodes: boolean): Label[] =>
    eraseDups(ms.flatMap(m => isLocalIn(ms, levelTarget(outer, ms, m.unknown.name)) === nodes
        ? [{ ...m.unknown, name: levelRep(rep, outer, ms, m.unknown.name) }] : []), labelEq);

/** The level's path conditions, between the facts their labels stand for, less those merging made trivial. */
const levelEdges = (rep: (n: string) => string, outer: Label[], ms: Match[]): Edge[] =>
    eraseDups(ms.flatMap(m => m.conditions.flatMap(c => c.type === "path"
        ? [[levelRep(rep, outer, ms, m.unknown.name), { ...c, labelRight: levelRep(rep, outer, ms, c.labelRight) }] as Edge]
        : [])).filter(e => !trivial(e)), edgeEq);

/** The form of the level `ms`, with the flag `e`, inside the labels `outer` (`levelForm`). */
export function levelForm(e: boolean, rep: (n: string) => string, outer: Label[], ms: Match[]): Form {
    return {
        exists: e,
        nodes: levelFacts(rep, outer, ms, true),
        typed: levelFacts(rep, outer, ms, false),
        edges: levelEdges(rep, outer, ms),
        conds: condForms(z => levelRep(rep, outer, ms, z), [...outer, ...ms.map(m => m.unknown)], ms)
    };
}

/** The forms of the existential conditions of the matches (`condForms`). */
const condForms = (rep: (n: string) => string, outer: Label[], ms: Match[]): Form[] =>
    ms.flatMap(m => m.conditions.flatMap((c: Condition) =>
        c.type === "existential" ? [levelForm(c.exists, rep, outer, c.matches)] : []));

/* ---------------- Specifications ---------------- */

/** Every bijection of `xs` onto `ys` that keeps types, as pairs of names (`bijections`). */
function bijections(xs: Label[], ys: Label[]): Pairs[] {
    if (xs.length === 0) {
        return ys.length === 0 ? [[]] : [];
    }
    const [x, ...rest] = xs;
    return eraseDups(ys.filter(y => y.type === x.type), labelEq).flatMap(y => {
        const i = ys.findIndex(z => labelEq(z, y));
        return bijections(rest, [...ys.slice(0, i), ...ys.slice(i + 1)])
            .map(b => [[x.name, y.name] as [string, string], ...b]);
    });
}

/** Every label the matches declare, at any depth (`declaredMatches`). */
const declaredMatches = (ms: Match[]): string[] =>
    ms.flatMap(m => [m.unknown.name, ...m.conditions.flatMap(c => c.type === "existential" ? declaredMatches(c.matches) : [])]);

/** Every path condition names a label in scope (`isScopedMatches`). */
function isScopedMatches(scope: string[], ms: Match[]): boolean {
    for (const m of ms) {
        const inner = [m.unknown.name, ...scope];
        if (!m.conditions.every(c => c.type === "path" ? scope.includes(c.labelRight) : isScopedMatches(inner, c.matches))) {
            return false;
        }
        scope = inner;
    }
    return true;
}

/** Each label is declared once, none in `scope`, and every label named is in scope (`bindsOnceDeep`). */
const bindsOnceDeep = (scope: string[], ms: Match[]) =>
    nodup(declaredMatches(ms)) && declaredMatches(ms).every(n => !scope.includes(n)) && isScopedMatches(scope, ms);

/** The givens of the specification that its matches use (`Specification.usedGiven`). */
const usedGiven = (s: Specification): Label[] => usedGivens(s.given, s.matches).map(g => g.label);

/** The specification can be put in canonical form (`Specification.canonical`). */
const canonical = (s: Specification) =>
    nodup(usedGiven(s).map(l => l.name)) && bindsOnceDeep(usedGiven(s).map(l => l.name), s.matches);

/** The specification's canonical form: its matches, inside the givens they use (`Specification.form`). */
const form = (s: Specification): Form => levelForm(true, n => n, usedGiven(s), s.matches);

/* ---------------- Canonical labelling of a form ---------------- */

const id = (k: Key): Key => k;

/** How a level's key writes the label `x`, its nodes ordered `o` inside the labels `outer` (`formNum`). */
const formNum = (outer: string[], o: string[]) => (x: string): Key => {
    const i = indexIn(x, o);
    if (i !== undefined) {
        return [1, i];
    }
    const j = indexIn(x, outer);
    return j !== undefined ? [0, j] : [2, ...nameKey(x)];
};

/** An edge's key, from whichever end gives the lesser key (`formEdgeKey`). */
const formEdgeKey = (num: (x: string) => Key) => (e: Edge): Key => {
    const k1 = listKey(id, [num(e[0]), listKey(roleKey, e[1].rolesLeft), listKey(roleKey, e[1].rolesRight), num(e[1].labelRight)]);
    const k2 = listKey(id, [num(e[1].labelRight), listKey(roleKey, e[1].rolesRight), listKey(roleKey, e[1].rolesLeft), num(e[0])]);
    return compareKeys(k1, k2) <= 0 ? k1 : k2;
};

/** The keys, sorted, each once (`setKey`). */
const setKey = (ks: Key[]): Key => listKey(id, eraseDups(sortKeys(ks), keyEq));

/** The type of the node `x` (`nodeType`). */
const nodeType = (ns: Label[], x: string): string => ns.find(l => l.name === x)?.type ?? "";

/** A node's type; the spec's colour of a node is empty here (`nodeKey` with `noColour`). */
const nodeKey = (ns: Label[], x: string): Key => [...nameKey(nodeType(ns, x)), ...listKey((n: number) => [n], [])];

/** The key of a level under the order `o` of its nodes (`levelKey`). */
const levelKey = (outer: string[], o: string[], e: boolean, ns: Label[], ts: Label[], es: Edge[], conds: Key[]): Key => [
    e ? 1 : 0,
    ...listKey(x => nodeKey(ns, x), o),
    ...setKey(ts.map(l => [...formNum(outer, o)(l.name), ...nameKey(l.type)])),
    ...setKey(es.map(formEdgeKey(formNum(outer, o)))),
    ...setKey(conds)
];

/**
 * The graph refinement reads of a form inside the labels `outer`, each node
 * coloured by its type (`formGraph`). The search individualizes its nodes in
 * it.
 */
const formGraph = (outer: string[], F: Form): CGraph => ({
    nodes: Array.from(new Set([...outer, ...F.nodes.map(l => l.name)])),
    colour: x => {
        const j = indexIn(x, outer);
        return j !== undefined ? [1, j] : [2, ...nodeKey(F.nodes, x)];
    },
    edges: [
        ...F.typed.map(l => [l.name, [1, ...nameKey(l.type)], l.name] as [string, Key, string]),
        ...F.edges.flatMap(e => [
            [e[0], [0, ...listKey(roleKey, e[1].rolesLeft), ...listKey(roleKey, e[1].rolesRight)], e[1].labelRight],
            [e[1].labelRight, [0, ...listKey(roleKey, e[1].rolesRight), ...listKey(roleKey, e[1].rolesLeft)], e[0]]
        ] as [string, Key, string][])
    ]
});

/** Every label a form names, at any depth: in its typed facts, its edges, and those of its conditions. */
function namedIn(F: Form): string[] {
    const out: string[] = [];
    const walk = (G: Form) => {
        out.push(...G.typed.map(l => l.name));
        out.push(...G.edges.flatMap(e => [e[0], e[1].labelRight]));
        G.conds.forEach(walk);
    };
    walk(F);
    return Array.from(new Set(out));
}

/**
 * The key of the condition `F` inside the labels `outer` and an order `o` of
 * the level's nodes, computed once for each assignment of positions to the
 * labels `F` names.
 *
 * The level's key asks for its conditions' keys under every order its search
 * reaches, and a condition deep in a specification is asked for once per leaf
 * of every level above it. Its key is a function of the positions
 * `[...outer, ...o]` gives the labels it names, in its own typed facts and
 * edges and in those of its conditions, and of how many positions there are:
 * those positions are all `formNum` writes of them, and the positions left
 * over are the ones it names nowhere, whichever label sits in each. A label
 * bound below the condition is in no enclosing scope, so it takes no position
 * and `namedIn` naming it costs only a constant. So two orders that place the
 * labels it names alike give one key, and the first of them is the answer for
 * all of them.
 */
function condKey(outer: string[], F: Form): (o: string[]) => Key {
    const names = namedIn(F);
    const keys = new Map<string, Key>();
    return o => {
        const scope = [...outer, ...o];
        const at = `${o.length}:${names.map(n => indexIn(n, scope) ?? -1).join(",")}`;
        let k = keys.get(at);
        if (k === undefined) {
            k = canon(scope, F)[1];
            keys.set(at, k);
        }
        return k;
    };
}

/** The canonical order of a form's nodes inside the labels `outer`, and its key (`Form.canon`). */
export function canon(outer: string[], F: Form): [string[], Key] {
    const conds = F.conds.map(c => condKey(outer, c));
    const key = (o: string[]): Key =>
        levelKey(outer, o, F.exists, F.nodes, F.typed, F.edges, conds.map(c => c(o)));
    const names = F.nodes.map(l => l.name);
    const { cell, inv } = labelling(formGraph(outer, F));
    return canonicalLeaf(cell, inv, key, names) ?? [names, key(names)];
}

/**
 * Each correspondence of `s`'s used givens to `t`'s under which the two are
 * equivalent: a bijection `gamma` of the givens that keeps types, under which
 * the two forms have one canonical key, each taken inside its givens in
 * `gamma`'s order (`canon`); empty unless both can be put in canonical form
 * (`Specification.correspondences`). Every correspondence is returned, not
 * the first: a form's symmetries relate each of them, and the rule's user
 * query may name the reader under any one (`symmetric-givens`,
 * `tied-givens-second-correspondence`). An assignment of givens of the right
 * types that no symmetry relates is never returned (`swapped-givens`).
 */
export function correspondences(s: Specification, t: Specification): Pairs[] {
    return correspondencesOf(prepare(s), prepare(t));
}

/** The specifications are equivalent (`Specification.equivalent`). */
export const equivalent = (s: Specification, t: Specification): boolean => correspondences(s, t).length > 0;

/**
 * A specification made ready for `correspondencesOf`: whether it can be put
 * in canonical form, its used givens, its form, a summary that equivalent
 * specifications share, and its canonical key under each order of its givens
 * asked for so far. Preparing a specification once lets a caller compare it
 * with many others without recomputing any of these.
 */
export interface Prepared {
    readonly canonical: boolean;
    readonly givens: Label[];
    readonly form: Form;
    readonly summary: string;
    readonly keys: Map<string, Key>;
}

export function prepare(s: Specification): Prepared {
    if (!canonical(s)) {
        return { canonical: false, givens: [], form: { exists: true, nodes: [], typed: [], edges: [], conds: [] }, summary: "", keys: new Map() };
    }
    const givens = usedGiven(s);
    const F = form(s);
    return {
        canonical: true,
        givens,
        form: F,
        summary: JSON.stringify([givens.map(g => g.type).sort(), formSummary(F)]),
        keys: new Map()
    };
}

/**
 * A summary of a form that is a function of its canonical key, whatever the
 * order of its givens: the types of its nodes, the sets of the types of its
 * typed facts and of the roles of its edges, each edge's roles in either
 * direction, and the set of its conditions' summaries. Forms with different
 * summaries have different keys, so they have no correspondence; forms with
 * one summary may still differ.
 */
function formSummary(F: Form): unknown[] {
    const set = (xs: string[]) => Array.from(new Set(xs)).sort();
    const roles = (rs: Role[]) => rs.map(r => `${r.predecessorType}.${r.name}`).join("/");
    return [
        F.exists,
        F.nodes.map(l => l.type).sort(),
        set(F.typed.map(l => l.type)),
        set(F.edges.map(e => [roles(e[1].rolesLeft), roles(e[1].rolesRight)].sort().join("|"))),
        set(F.conds.map(c => JSON.stringify(formSummary(c))))
    ];
}

/** The canonical key of a prepared specification inside its givens in the order `outer`, computed once. */
function keyOf(p: Prepared, outer: string[]): Key {
    const memo = outer.join("\u0000");
    let key = p.keys.get(memo);
    if (key === undefined) {
        key = canon(outer, p.form)[1];
        p.keys.set(memo, key);
    }
    return key;
}

/**
 * The correspondences of two prepared specifications: those of
 * `correspondences`. Specifications whose summaries differ have none, so they
 * are refused before any bijection is tried.
 */
export function correspondencesOf(p: Prepared, q: Prepared): Pairs[] {
    if (!(p.canonical && q.canonical) || p.summary !== q.summary) {
        return [];
    }
    return bijections(p.givens, q.givens).filter(gamma =>
        keyEq(keyOf(p, gamma.map(x => x[0])), keyOf(q, gamma.map(x => x[1]))));
}

/**
 * The facts a correspondence `gamma` gives the givens of the second
 * specification: each takes the fact `env` binds to the given of the first it
 * corresponds to (`assignment`).
 */
export function assignment<F>(gamma: Pairs, env: Map<string, F>): Map<string, F> {
    const out = new Map<string, F>();
    const seen = new Set<string>();
    for (const [a, b] of gamma) {
        if (seen.has(b)) {
            continue;
        }
        seen.add(b);
        if (env.has(a)) {
            out.set(b, env.get(a)!);
        }
    }
    return out;
}
