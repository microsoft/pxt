/// <reference path="../../localtypings/pxtpackage.d.ts"/>
/// <reference path="../commonutil.ts"/>

namespace pxt.packageUtils {
    import U = pxtc.Util;

    export function getVersionProtocol(version: string): string {
        const separator = version.indexOf(":");
        return separator < 0 ? "" : version.slice(0, separator);
    }

    export function isVariantDisabled(config: PackageConfig, variant: string): boolean {
        return !!config && !!config.disablesVariants && config.disablesVariants.indexOf(variant) >= 0;
    }

    /** Identifies native build files whose contents are supplied by the target bundle. */
    export function isBuildFile(filename: string): boolean {
        return ["Makefile", "sdkconfig.defaults", "CMakeLists.txt"].indexOf(filename) >= 0 ||
            U.endsWith(filename, ".mk");
    }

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

    /**
     * Looks up the target's copy of the library being built, using its folder name.
     * Returns undefined for user projects, where no rootBundleId was supplied.
     * @example getRootBundledPackage(target.bundledpkgs, request.rootBundleId)
     */
    export function getRootBundledPackage(
        bundledPackages: Map<Map<string>>,
        rootBundleId?: string
    ): Map<string> | undefined {
        if (rootBundleId === undefined) return undefined;
        if (typeof rootBundleId != "string" || !rootBundleId)
            U.userError("Invalid root bundle ID.");
        const files = bundledPackages && U.lookup(bundledPackages, rootBundleId);
        if (!files)
            U.userError(`Root bundle ${rootBundleId} is not in the target bundle.`);
        return files;
    }

    export interface ExtensionPackage {
        id: string;
        path: string;
        config: PackageConfig;
        files: string[];
        version: string;
        bundleId?: string;
        disabled: boolean;
    }

    /**
     * Shares dependency resolution and file selection between native generation and request preparation.
     * The target must already have the requested variant applied.
     * @example prepareExtensionPackages(files, variantTarget, variant, message => host.logger.log(message))
     */
    export function prepareExtensionPackages(
        files: Map<string>,
        target: TargetBundle,
        variant: string,
        log: (message: string) => void
    ): ExtensionPackage[] {
        const configs: Map<PackageConfig> = Object.create(null);
        const aliases: Map<string[]> = Object.create(null);
        for (const filename of Object.keys(files).sort()) {
            const match = /^(pxt_modules\/(.+)\/)?pxt\.json$/.exec(filename);
            if (!match) continue;
            const path = match[1] || "";
            const config = configs[path] = JSON.parse(files[filename]) as PackageConfig;
            // Nested module paths resolve exactly, not through package-name aliases.
            if (!path || match[2].indexOf("/") >= 0) continue;
            for (const id of [match[2], config.name]) {
                if (!id) continue;
                for (const alias of [id, id.replace(/---.*/, "")]) {
                    const paths = aliases[alias] || (aliases[alias] = []);
                    if (paths.indexOf(path) < 0) paths.push(path);
                }
            }
        }
        const resolvePath = (id: string): string => {
            if (id == "this") return "";
            const exact = "pxt_modules/" + id + "/";
            if (configs[exact]) return exact;
            const paths = aliases[id];
            if (paths && paths.length > 1)
                U.userError(`extension ${id} matches multiple directories: ${paths.join(", ")}`);
            return paths && paths[0];
        };
        const dependencies = (path: string): Map<string> => getConfigDependencies(
            configs[path], !path, false, id => resolvePath(id) != null
        );
        const packages: Map<ExtensionPackage> = Object.create(null);
        const runtimePackages: Map<boolean> = Object.create(null);
        const versions: Map<string[]> = Object.create(null);
        const visit = (id: string, version: string, runtime: boolean): void => {
            const path = resolvePath(id);
            if (path == null || !configs[path])
                U.userError(`extension ${id} is missing pxt.json`);
            // Agent Note: record versions before skipping visited packages, so wildcards cannot hide explicit bundle IDs.
            const references = versions[path] || (versions[path] = []);
            version = version || "*";
            if (references.indexOf(version) < 0) references.push(version);
            if (runtimePackages[path] || (!runtime && packages[path])) return;
            if (runtime) runtimePackages[path] = true;
            if (!packages[path]) {
                const config = configs[path];
                if (!config.dependencies || !Array.isArray(config.files))
                    U.userError(`Invalid pxt.json in extension ${id}`);
                removeUnsupportedPackageConfigFields(config, path + "pxt.json", log);
                packages[path] = {
                    id: path ? path.slice("pxt_modules/".length, -1) : "this",
                    path, config, files: [], version: "", disabled: false
                };
            }
            const deps = dependencies(path);
            for (const dep of Object.keys(deps).sort())
                visit(dep, deps[dep], runtime);
            for (const dep of Object.keys(configs[path].cppDependencies || {}).sort())
                visit(dep, configs[path].cppDependencies[dep], false);
        };
        visit("this", "file:.", true);
        for (const path of Object.keys(packages)) {
            const pkg = packages[path];
            const explicitVersions = versions[path].filter(version => version != "*").sort();
            if (explicitVersions.length > 1)
                U.userError(`extension ${pkg.id} has conflicting versions: ${explicitVersions.join(", ")}`);
            pkg.version = explicitVersions[0] || "*";
            pkg.bundleId = getBundledPackageId(target.bundledpkgs, pkg.id, pkg.version);
            pkg.files = getConfigFiles(
                pkg.config, !path, target, id => !!runtimePackages[resolvePath(id)],
                condition => log(`invalid dependency expression: ${condition} in ${pkg.id}`)
            );
            pkg.disabled = isVariantDisabled(pkg.config, variant) ||
                Object.keys(dependencies(path)).some(id => isVariantDisabled(configs[resolvePath(id)], variant));
        }
        return U.values(packages).sort((a, b) =>
            a.path == b.path ? 0 : !a.path ? 1 : !b.path ? -1 : U.strcmp(a.id, b.id));
    }

    /** Removes obsolete native build settings from a parsed package config, warning for each field. */
    export function removeUnsupportedPackageConfigFields(
        config: PackageConfig,
        filename: string,
        warn: (message: string) => void
    ): void {
        const legacy: PackageConfig & { npmDependencies?: unknown; platformio?: unknown } = config;
        for (const field of ["npmDependencies", "platformio"] as const) {
            if (Object.prototype.hasOwnProperty.call(legacy, field)) {
                warn(`${filename}: "${field}" is no longer supported and will be ignored.`);
                delete legacy[field];
            }
        }
    }

    export function getConfigDependencies(
        config: PackageConfig,
        includeTests: boolean,
        includeCpp: boolean,
        isTestDependencyAvailable: (id: string, version: string) => boolean
    ): Map<string> {
        if (!config) return {};
        const dependencies = { ...config.dependencies };
        if (includeTests) {
            for (const id of Object.keys(config.testDependencies || {})) {
                const version = config.testDependencies[id];
                if (isTestDependencyAvailable(id, version))
                    dependencies[id] = version;
            }
        }
        if (includeCpp)
            U.jsonMergeFrom(dependencies, config.cppDependencies);
        return dependencies;
    }

    /** Evaluates fileDependencies with && taking precedence over ||, without reading target or package globals. */
    export function evaluateDependencyCondition(
        condition: string,
        target: Pick<AppTarget, "id" | "platformid">,
        hasDependency: (id: string) => boolean,
        onInvalidCondition: (condition: string) => void
    ): boolean {
        if (!condition || !condition.trim()) return true;
        const evaluate = (term: string): boolean => {
            term = term.trim();
            if (term[0] == "!") return !evaluate(term.slice(1));
            if (/^[\w-]+$/.test(term)) return hasDependency(term);
            const match = /^target:(\w+)$/.exec(term);
            if (match) return match[1] == target.id || match[1] == target.platformid;
            onInvalidCondition(term);
            return false;
        };
        return condition.split("||").some(c => c.split("&&").every(evaluate));
    }

    export function getConfigFiles(
        config: PackageConfig,
        includeTests: boolean,
        target: Pick<AppTarget, "id" | "platformid">,
        hasDependency: (id: string) => boolean,
        onInvalidCondition: (condition: string, filename: string) => void
    ): string[] {
        const files = config.files.concat(includeTests ? config.testFiles || [] : []);
        if (!config.fileDependencies) return files;
        return files.filter(filename => evaluateDependencyCondition(
            U.lookup(config.fileDependencies, filename),
            target,
            hasDependency,
            condition => onInvalidCondition(condition, filename)
        ));
    }
}
