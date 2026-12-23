/* eslint-disable @typescript-eslint/no-explicit-any -- generic plugin wrapper bridges Rollup's wide hook signatures (any-typed) with `unknown` cache values; matching Rollup's internal AnyFunction shape is required for ObjectHook compatibility. */
import type { FileCache } from "@visulima/packem-share/utils";
import { hashFile } from "@visulima/packem-share/utils";
import { join } from "@visulima/path";
import type { EmittedAsset, EmittedFile, ObjectHook, Plugin, TransformPluginContext } from "rollup";

import { getCacheHash } from "../utils";

type AnyFunction = (...arguments_: any[]) => any;

type UnwrapHook<T> = T extends ObjectHook<infer H> ? H : T extends AnyFunction ? T : never;
type HookReturn<T> = UnwrapHook<NonNullable<T>> extends AnyFunction ? Awaited<ReturnType<UnwrapHook<NonNullable<T>>>> : never;

type NamedAsset = EmittedAsset & { fileName: string };

/** What a transform returned, and what it did besides. */
interface CachedTransform {
    /** The files it emitted. */
    assets: NamedAsset[];
    /** The files it was told to watch, with the hashes of their contents. The result is only good for these contents. */
    dependencies: Record<string, string>;
    result: unknown;
}

const isNamedAsset = (file: EmittedFile): file is NamedAsset => file.type === "asset" && file.fileName !== undefined;

const getHandler = (plugin: ObjectHook<AnyFunction> | AnyFunction): AnyFunction => {
    if (typeof plugin === "function") {
        return plugin;
    }

    return (plugin as { handler: AnyFunction }).handler;
};

/**
 * Keeps the results of a plugin's `transform` hook on disk, for the next build.
 *
 * Only `transform` has inputs that can be checked: the code it is given, and the files it watches. What `resolveId`
 * returns depends on which files exist, and `load` reads what the cache would have to read to check it.
 */
const cachePlugin = (plugin: Plugin, cache: FileCache, subDirectory = ""): Plugin => {
    // When the cache is disabled, the wrapper would still hash every module's id and
    // full source on each hook (to build a cache key) only for `cache.get()` to
    // return undefined immediately. Skip wrapping entirely and return the plugin
    // as-is so it runs natively — keeping its own hook filters. `isEnabled` is set
    // before build options are constructed, so it's stable for the wrapper's lifetime.
    if (!cache.isEnabled || !plugin.transform) {
        return plugin;
    }

    const pluginPath = join(subDirectory, plugin.name);
    const transform = getHandler(plugin.transform);

    // Many modules can depend on the same file, which is read once per build.
    const dependencyHashes = new Map<string, string | undefined>();

    const hashDependency = (file: string): string | undefined => {
        if (!dependencyHashes.has(file)) {
            dependencyHashes.set(file, hashFile(file));
        }

        return dependencyHashes.get(file);
    };

    const cachedTransform = async function (
        this: TransformPluginContext,
        code: string,
        id: string,
        ...rest: unknown[]
    ): Promise<HookReturn<Plugin["transform"]>> {
        const cacheKey = join("transform", getCacheHash(id), getCacheHash(code));
        const cached = cache.get<CachedTransform>(cacheKey, pluginPath);

        if (cached && Object.entries(cached.dependencies).every(([file, hash]) => hashDependency(file) === hash)) {
            for (const file of Object.keys(cached.dependencies)) {
                this.addWatchFile(file);
            }

            for (const asset of cached.assets) {
                this.emitFile(asset);
            }

            return cached.result as HookReturn<Plugin["transform"]>;
        }

        // Rollup's plugin-context methods are closures that don't read `this`, so an
        // object that inherits from the context can stand in for it and override two of them.
        const watchFiles: string[] = [];
        const emittedFiles: EmittedFile[] = [];
        const context = Object.create(this) as TransformPluginContext;

        context.addWatchFile = (file: string): void => {
            watchFiles.push(file);
            this.addWatchFile(file);
        };

        context.emitFile = (file: EmittedFile): string => {
            emittedFiles.push(file);

            return this.emitFile(file);
        };

        const result: unknown = await transform.call(context, code, id, ...rest);

        // Most transforms do nothing for most modules, and doing nothing again is faster than reading that from a file.
        if (result === undefined || result === null) {
            return result;
        }

        const dependencies = watchFiles.map((file) => [file, hashDependency(file)] as const);

        // The code can name a file without a fixed name by its reference id, which another build does not have to repeat.
        // A dependency that cannot be read, such as a directory, cannot be compared later.
        if (emittedFiles.every((file) => isNamedAsset(file)) && dependencies.every(([, hash]) => hash !== undefined)) {
            cache.set(cacheKey, { assets: emittedFiles, dependencies: Object.fromEntries(dependencies), result }, pluginPath);
        }

        return result;
    };

    // Keep a native `filter` of the hook, so the bundler skips the cache lookup for modules the plugin does not handle.
    const hook = typeof plugin.transform === "object" ? { ...plugin.transform, handler: cachedTransform } : cachedTransform;

    return {
        ...plugin,

        async buildStart(options) {
            dependencyHashes.clear();

            if (plugin.buildStart) {
                await getHandler(plugin.buildStart).call(this, options);
            }
        },

        name: `cached(${plugin.name})`,

        transform: hook,
    };
};

export default cachePlugin;
