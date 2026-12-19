import { existsSync, readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { DistributionRules } from "../../src/distribution/distribution-rules";
import { refusalOfError, RuleRefusal } from "../../src/distribution/rule-refusal";
import { buildRuleFeeds } from "../../src/specification/feed-builder";
import { SpecificationParser } from "../../src/specification/specification-parser";

/**
 * Run jinaga-spec's rule verdicts against this library's loader.
 *
 * jinaga-spec states which distribution rules a replicator's loader accepts
 * and why it refuses the rest (`Rule.check`, `JinagaSpec/Content.lean`), and
 * how many feeds it keeps for a rule it accepts (`Rule.feeds`). Two vector
 * sets carry those verdicts, and both expectations are read from the vectors
 * rather than copied out of them, so moving the pin moves what this asserts:
 *
 *   * every rule of every `vectors/fact-read/` and `vectors/content/` vector
 *     loads exactly when its `refusal` is null, and is refused naming that
 *     same refusal otherwise; and
 *   * every `vectors/established/` vector's `ruleFeeds`, the number of feeds
 *     jinaga-spec keeps for its share specification, is the number
 *     `buildRuleFeeds` keeps.
 *
 * jinaga-spec's own runners live in its `ports/typescript/`, which this
 * repository cannot change, and none of them drives this library's loader. So
 * this runner lives here, beside the pin it reads, and takes a jinaga-spec
 * checkout as an argument: `npm run conformance:rules -- /path/to/jinaga-spec`.
 *
 * **The `conformance` job in `main.yml` does not run it**, although that job
 * already checks jinaga-spec out at the pin for the other runners, so a green
 * run of it covers three vector sets rather than five. The step was written
 * and the push refused: the night shift's token may not write a workflow file.
 * Run this by hand until that step is added.
 */

/** A rule of a vector: its text, and the refusal jinaga-spec's loader gives it. */
interface VectorRule {
    shareText: string;
    userText: string | null;
    refusal: RuleRefusal | null;
}

interface PolicyVector {
    name?: string;
    rules?: VectorRule[];
    policy?: { rules?: VectorRule[] };
}

interface EstablishedVector {
    name?: string;
    shareText?: string;
    /** How many feeds `Rule.feeds` keeps for `shareText`. */
    ruleFeeds?: number;
}

export interface Report {
    /** One line per rule whose verdict disagrees with the vector. */
    failures: string[];
    /** How many rules were loaded. */
    rules: number;
    /** How many of those the vector refuses. */
    refused: number;
    /** How many established vectors state a feed count. */
    feeds: number;
}

/** A policy holding one rule, as a replicator is configured with it. */
function policyOf(rule: VectorRule): string {
    return `distribution {\n    share ${rule.shareText}    with ${rule.userText ?? "everyone\n"}}\n`;
}

function vectorsIn<T>(directory: string): { file: string; vector: T }[] {
    const files = readdirSync(directory).filter(file => file.endsWith(".json")).sort();
    if (files.length === 0) {
        throw new Error(`No vectors in ${directory}.`);
    }
    return files.map(file => ({ file, vector: JSON.parse(readFileSync(join(directory, file), "utf8")) as T }));
}

/**
 * Check every rule of every vector under `vectors`, which holds jinaga-spec's
 * `vectors` directory.
 */
export function checkRuleVectors(vectors: string): Report {
    const failures: string[] = [];
    let rules = 0;
    let refusedCount = 0;
    let feeds = 0;

    for (const set of ["fact-read", "content"]) {
        for (const { file, vector } of vectorsIn<PolicyVector>(join(vectors, set))) {
            const ruleList = vector.rules ?? vector.policy?.rules ?? [];
            ruleList.forEach((rule, index) => {
                rules++;
                if (rule.refusal !== null) {
                    refusedCount++;
                }
                const where = `${set}/${vector.name ?? file} rule ${index}`;
                let refusal: RuleRefusal | null = null;
                let thrown: unknown;
                try {
                    DistributionRules.loadFromDescription(policyOf(rule));
                }
                catch (error) {
                    thrown = error;
                    refusal = refusalOfError(error);
                }
                if (thrown !== undefined && refusal === null) {
                    const error = thrown as Error;
                    failures.push(`${where}: refused without naming a refusal: ` +
                        `${error.name}: ${error.message.split("\n")[0]}`);
                }
                else if (refusal !== rule.refusal) {
                    failures.push(`${where}: refusal is ${JSON.stringify(refusal)}, ` +
                        `jinaga-spec says ${JSON.stringify(rule.refusal)}`);
                }
            });
        }
    }

    for (const { file, vector } of vectorsIn<EstablishedVector>(join(vectors, "established"))) {
        if (typeof vector.ruleFeeds !== "number" || typeof vector.shareText !== "string") {
            continue;
        }
        feeds++;
        const where = `established/${vector.name ?? file}`;
        try {
            const parser = new SpecificationParser(vector.shareText);
            parser.skipWhitespace();
            const kept = buildRuleFeeds(parser.parseRuleSpecification());
            if (kept.length !== vector.ruleFeeds) {
                failures.push(`${where}: keeps ${kept.length} feeds, jinaga-spec says ${vector.ruleFeeds}`);
            }
        }
        catch (error) {
            const thrown = error as Error;
            failures.push(`${where}: ${thrown.name}: ${thrown.message.split("\n")[0]}`);
        }
    }

    return { failures, rules, refused: refusedCount, feeds };
}

/**
 * `npm run conformance:rules -- <jinaga-spec checkout>`, or with
 * `JINAGA_SPEC` naming one. Defaults to a sibling checkout, as jinaga-spec's
 * own runners default to a sibling jinaga.js.
 */
function main(): void {
    const checkout = resolve(process.argv[2] ?? process.env.JINAGA_SPEC ?? join(__dirname, "../../../jinaga-spec"));
    const vectors = join(checkout, "vectors");
    if (!existsSync(vectors)) {
        process.stderr.write(`No vectors at ${vectors}. ` +
            `Pass a jinaga-spec checkout at the commit conformance/jinaga-spec.ref pins, ` +
            `or set JINAGA_SPEC.\n`);
        process.exit(1);
    }
    const { failures, rules, refused, feeds } = checkRuleVectors(vectors);
    for (const failure of failures) {
        process.stdout.write(`FAIL ${failure}\n`);
    }
    process.stdout.write(`Checked ${rules} rules of the fact-read and content vectors, ${refused} of them ` +
        `refusals, and the feeds ${feeds} established vectors state: ` +
        `${failures.length} ${failures.length === 1 ? "disagreement" : "disagreements"} with jinaga-spec.\n`);
    process.exit(failures.length === 0 ? 0 : 1);
}

if (require.main === module) {
    main();
}
