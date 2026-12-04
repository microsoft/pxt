namespace pxt.packageUtils {
    import U = pxtc.Util;

    /**
     * Resolves an explicit embedded package or the target's default package for a wildcard dependency.
     * File paths and package display names never identify trusted build files.
     * @example getBundledPackageId(target.bundledpkgs, "core", "embed:core---board")
     */
    export function getBundledPackageId(
        bundledPackages: Map<Map<string>>,
        id: string,
        version?: string
    ): string | undefined {
        if (!bundledPackages) return undefined;
        if (version && getVersionProtocol(version) == "embed") {
            const bundleId = version.slice("embed:".length);
            return U.lookup(bundledPackages, bundleId) ? bundleId : undefined;
        }
        return (!version || version == "*") && U.lookup(bundledPackages, id) ? id : undefined;
    }
}

namespace pxt.cpp {
    import U = pxtc.Util;

    /**
     * Adapts an already loaded MainPackage graph for native extension generation.
     * @example createExtensionInfoOptions(mainPkg)
     */
    export function createExtensionInfoOptions(mainPkg: MainPackage): packageUtils.ExtensionInfoOptions {
        const host = mainPkg.host();
        const rootBundleId = host.getBundledPackageId?.(mainPkg);
        const input: packageUtils.ExtensionInfoOptions = {
            rootId: mainPkg.id,
            packages: Object.create(null)
        };
        for (const pkg of mainPkg.sortedDeps(true)) {
            const bundleId = (pkg == mainPkg ? rootBundleId : host.getBundledPackageId?.(pkg)) ??
                packageUtils.getBundledPackageId(pxt.appTarget.bundledpkgs, pkg.id, pkg.version());
            const config = U.clone(pkg.config);
            const resolveDependencies = (deps: Map<string>): Map<string> => {
                const result: Map<string> = Object.create(null);
                for (const id of Object.keys(deps || {})) {
                    const dep = pkg.resolveDep(id);
                    if (!dep)
                        U.userError(`extension ${pkg.id} has an unresolved dependency: ${id}`);
                    result[id] = dep.id;
                }
                return result;
            };
            const dependencies = resolveDependencies(pkg.dependencies());
            const cppDependencies = resolveDependencies(config.cppDependencies);
            config.dependencies = {};
            delete config.cppDependencies;
            delete config.testDependencies;
            if (pkg != mainPkg || pkg.ignoreTests) {
                delete config.testFiles;
            }
            const files: Map<string> = Object.create(null);
            for (const fn of config.files.concat(config.testFiles || [])) {
                if (packageUtils.isBuildFile(fn)) continue;
                const content = pkg.readFile(fn);
                if (content != null) files[fn] = content;
            }
            input.packages[pkg.id] = {
                config, files, source: { version: pkg.version() }, bundleId,
                nativeName: pkg == mainPkg && !rootBundleId ? "this" : pkg.config.name,
                dependencies, cppDependencies
            };
        }
        return input;
    }
}
