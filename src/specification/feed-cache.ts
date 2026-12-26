import { computeObjectHash } from "../fact/hash";
import { FactReference, ReferencesByName } from "../storage";
import { Skeleton, skeletonOfSpecification } from "./skeleton";
import { Specification } from "./specification";

interface FeedIdentifier {
    start: {
        factReference: FactReference;
        index: number;
    }[];
    skeleton: Skeleton;
}

export interface FeedObject {
    namedStart: ReferencesByName;
    feed: Specification;
}

export class FeedCache {
    // A Map rather than an object: a hash arrives from the wire, and an object
    // answers for every name it inherits from Object.prototype, so a hash
    // nobody registered would resolve to a feed that does not exist. A Map also
    // holds the registrations of every earlier call in place, so registering a
    // feed costs the same however many are already held.
    private feedByHash = new Map<string, FeedObject>();

    addFeeds(feeds: Specification[], namedStart: ReferencesByName): string[] {
        const feedHashes: string[] = [];
        const returned = new Set<string>();
        for (const feed of feeds) {
            const hash = computeFeedHash(feed, namedStart);
            this.feedByHash.set(hash, {
                namedStart,
                feed
            });
            if (!returned.has(hash)) {
                returned.add(hash);
                feedHashes.push(hash);
            }
        }
        return feedHashes;
    }

    getFeed(feed: string): FeedObject | undefined {
        return this.feedByHash.get(feed);
    }
}

/**
 * Compute the URL-safe hash that identifies a feed on the wire. This is the
 * same identifier the client sends to `GET /feeds/{hash}` and the same hash
 * the distribution engine records in its per-feed diagnostics, so the two
 * always agree.
 */
export function computeFeedHash(feed: Specification, namedStart: ReferencesByName): string {
    const skeleton = skeletonOfSpecification(feed);
    const indexedStart = skeleton.inputs.map(input => ({
        factReference: namedStart[feed.given[input.inputIndex].label.name],
        index: input.inputIndex
    }));
    const feedIdentifier: FeedIdentifier = {
        start: indexedStart,
        skeleton
    };
    return urlSafe(computeObjectHash(feedIdentifier));
}

function urlSafe(hash: string): string {
    return hash.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}