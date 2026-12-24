import type { FileCache } from "@visulima/packem-share";
import type { DependencyHashes } from "@visulima/packem-share/utils";
import { hashCacheDependencies, pruneStaleRollupCache } from "@visulima/packem-share/utils";
import type { RollupCache } from "rollup";

const dependenciesKey = (key: string): string => `dependencies-of-${key}`;

/** Reads the rollup cache an earlier build kept, without the modules that are out of date. */
const readRollupCache = (fileCache: FileCache, key: string, subDirectory?: string): RollupCache | undefined =>
    pruneStaleRollupCache(fileCache.get<RollupCache>(key, subDirectory), fileCache.get<DependencyHashes>(dependenciesKey(key), subDirectory));

/** Keeps a rollup cache for the next build, with what is needed to find out which modules are out of date by then. */
const writeRollupCache = (fileCache: FileCache, key: string, cache: RollupCache | undefined, subDirectory?: string): void => {
    fileCache.set(key, cache, subDirectory);
    fileCache.set(dependenciesKey(key), hashCacheDependencies(cache), subDirectory);
};

export { readRollupCache, writeRollupCache };
