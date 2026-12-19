import { existsSync, readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { boundErrors } from "../../src/specification/bound";
import { Specification } from "../../src/specification/specification";

/**
 * Run jinaga-spec's content vectors against `boundErrors`.
 *
 * `POST /content/{key}/read` answers 400 exactly when the reader's proof is
 * not bound (RR-1: `read` in jinaga-spec's `ports/typescript/content-store.ts`
 * returns `bad_request` on `!bound(proof)` and on nothing else). So each read
 * step of each vector states what `boundErrors` must say about that proof,
 * and the expectation is derived from the vector rather than copied from it:
 * moving the pin moves what this asserts.
 *
 * jinaga-spec's own runners live in its `ports/typescript/`, which this
 * repository cannot change, and none of them drives this library's view of
 * RR-1. So this runner lives here, beside the pin it reads, and takes a
 * jinaga-spec checkout as an argument. The `conformance` job in `main.yml`
 * already makes such a checkout and runs the other three runners against it;
 * until a step is added there for this one, run it by hand:
 * `npm run conformance:content -- /path/to/jinaga-spec`.
 */

/** A read step of a vector: the facts bound to the givens, and the response. */
interface ReadStep {
    read: { givens: unknown[] };
    expected: { status: number; code: string };
}

interface Vector {
    name: string;
    specification: Specification;
    steps: ReadStep[];
}

const isReadStep = (step: any): step is ReadStep => step.read !== undefined;

export interface Report {
    /** One line per read step whose refusal disagrees with the vector. */
    failures: string[];
    /** How many read steps were checked. */
    checked: number;
    /** How many of those the vector refuses with 400. */
    refused: number;
}

/**
 * Check every read step of every vector in `directory`, which holds
 * jinaga-spec's `vectors/content`.
 */
export function checkContentVectors(directory: string): Report {
    const files = readdirSync(directory).filter(file => file.endsWith(".json")).sort();
    if (files.length === 0) {
        throw new Error(`No content vectors in ${directory}.`);
    }
    const failures: string[] = [];
    let checked = 0;
    let refused = 0;
    for (const file of files) {
        const vector: Vector = JSON.parse(readFileSync(join(directory, file), "utf8"));
        for (const step of vector.steps.filter(isReadStep)) {
            checked++;
            const expectsRefusal = step.expected.status === 400;
            if (expectsRefusal) {
                refused++;
            }
            const errors = boundErrors(vector.specification, step.read.givens.length);
            if (expectsRefusal && errors.length === 0) {
                failures.push(`${vector.name}: the vector refuses the read with ` +
                    `${step.expected.status} ${step.expected.code}, and boundErrors reports nothing.`);
            }
            else if (!expectsRefusal && errors.length > 0) {
                failures.push(`${vector.name}: the vector answers the read with ` +
                    `${step.expected.status} ${step.expected.code}, and boundErrors reports ${JSON.stringify(errors)}.`);
            }
        }
    }
    // A vector set with nothing to refuse would pass vacuously.
    if (refused === 0) {
        throw new Error(`No content vector in ${directory} refuses a read with 400.`);
    }
    return { failures, checked, refused };
}

/**
 * `npm run conformance:content -- <jinaga-spec checkout>`, or with
 * `JINAGA_SPEC` naming one. Defaults to a sibling checkout, as jinaga-spec's
 * own runners default to a sibling jinaga.js.
 */
function main(): void {
    const checkout = resolve(process.argv[2] ?? process.env.JINAGA_SPEC ?? join(__dirname, "../../../jinaga-spec"));
    const directory = join(checkout, "vectors", "content");
    if (!existsSync(directory)) {
        process.stderr.write(`No content vectors at ${directory}. ` +
            `Pass a jinaga-spec checkout at the commit conformance/jinaga-spec.ref pins, ` +
            `or set JINAGA_SPEC.\n`);
        process.exit(1);
    }
    const { failures, checked, refused } = checkContentVectors(directory);
    for (const failure of failures) {
        process.stdout.write(`FAIL ${failure}\n`);
    }
    process.stdout.write(`${checked - failures.length} of ${checked} content vector read steps agree with ` +
        `boundErrors, ${refused} of them refusals.\n`);
    process.exit(failures.length === 0 ? 0 : 1);
}

if (require.main === module) {
    main();
}
