/**
 * fast-check with a pinned seed, so a property test that passes passes every
 * time. Set FC_SEED to explore other seeds by hand.
 */
import fc from "fast-check";

fc.configureGlobal({ seed: process.env.FC_SEED ? Number(process.env.FC_SEED) : 20261210 });

export { fc };
