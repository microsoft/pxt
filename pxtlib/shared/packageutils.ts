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

    /** Keeps the original package origin separate from its association with a target bundle. */
    export interface ExtensionPackageSource {
        version: string;
    }

    export interface ExtensionPackageInput {
        config: PackageConfig;
        files: Map<string>;
        source: ExtensionPackageSource;
        /** Native output directory, independent of the package ID and display name. */
        nativeName: string;
        /** Key in the server's target bundle; only that bundle supplies build-script contents. */
        bundleId?: string;
        /** Maps dependency aliases to keys in ExtensionInfoOptions.packages, not source versions. */
        dependencies: Map<string>;
        cppDependencies: Map<string>;
    }

    export interface ExtensionInfoOptions {
        rootId: string;
        packages: Map<ExtensionPackageInput>;
    }

    export interface ExtensionPackage extends ExtensionPackageInput {
        id: string;
        selectedFiles: string[];
        disabled: boolean;
    }

    /**
     * Selects native package files from an already resolved dependency graph.
     * The target must already have the requested variant applied.
     * @example prepareExtensionPackages(input, variantTarget, variant, message => host.logger.log(message))
     */
    export function prepareExtensionPackages(
        input: ExtensionInfoOptions,
        target: TargetBundle,
        variant: string,
        log: (message: string) => void
    ): ExtensionPackage[] {
        const isMap = (value: unknown): value is Map<unknown> =>
            !!value && typeof value == "object" && !Array.isArray(value);
        if (!input || typeof input.rootId != "string" || !input.rootId || !isMap(input.packages))
            U.userError("Invalid extension package input.");
        const packages: Map<ExtensionPackage> = Object.create(null);
        const runtimePackages: Map<boolean> = Object.create(null);
        const visit = (id: string, runtime: boolean): void => {
            if (typeof id != "string")
                U.userError("Invalid extension dependency ID.");
            const pkg = Object.prototype.hasOwnProperty.call(input.packages, id) && input.packages[id];
            if (!pkg)
                U.userError(`extension ${id} is missing package info`);
            if (runtimePackages[id] || (!runtime && packages[id])) return;
            if (runtime) runtimePackages[id] = true;
            if (!packages[id]) {
                if (!pkg.config || typeof pkg.config.name != "string" || !Array.isArray(pkg.config.files) ||
                    !pkg.config.files.every(filename => typeof filename == "string") ||
                    !isMap(pkg.files) || !pkg.source || typeof pkg.source.version != "string" ||
                    typeof pkg.nativeName != "string" || !pkg.nativeName ||
                    (pkg.bundleId !== undefined && (typeof pkg.bundleId != "string" || !pkg.bundleId)) ||
                    !isMap(pkg.dependencies) || !isMap(pkg.cppDependencies))
                    U.userError(`Invalid package info in extension ${id}`);
                const config = U.clone(pkg.config);
                removeUnsupportedPackageConfigFields(
                    config, id == input.rootId ? "pxt.json" : `pxt_modules/${id}/pxt.json`, log
                );
                packages[id] = {
                    ...pkg, id, config, selectedFiles: [], disabled: false
                };
            }
            for (const alias of Object.keys(pkg.dependencies).sort())
                visit(pkg.dependencies[alias], runtime);
            for (const alias of Object.keys(pkg.cppDependencies).sort())
                visit(pkg.cppDependencies[alias], false);
        };
        visit(input.rootId, true);
        const runtimeNames: Map<boolean> = Object.create(null);
        const addRuntimeName = (name: string): void => {
            runtimeNames[name] = runtimeNames[name.replace(/---.*/, "")] = true;
        };
        for (const pkg of U.values(packages)) {
            if (runtimePackages[pkg.id]) {
                addRuntimeName(pkg.id);
                if (pkg.id != input.rootId) addRuntimeName(pkg.config.name);
            }
            for (const dependencies of [pkg.dependencies, pkg.cppDependencies]) {
                for (const alias of Object.keys(dependencies)) {
                    if (runtimePackages[dependencies[alias]]) addRuntimeName(alias);
                }
            }
        }
        for (const pkg of U.values(packages)) {
            pkg.selectedFiles = getConfigFiles(
                pkg.config, pkg.id == input.rootId, target, id => !!runtimeNames[id],
                condition => log(`invalid dependency expression: ${condition} in ${pkg.id}`)
            );
            pkg.disabled = isVariantDisabled(pkg.config, variant) ||
                U.values(pkg.dependencies).some(id => isVariantDisabled(packages[id].config, variant));
            if (!pkg.disabled && pkg.bundleId && pkg.selectedFiles.some(isBuildFile) &&
                !U.lookup(target.bundledpkgs || {}, pkg.bundleId))
                U.userError(`Build files in extension ${pkg.id} require ${pkg.bundleId}, which is not in the target bundle.`);
        }
        return U.values(packages).sort((a, b) =>
            a.id == b.id ? 0 : a.id == input.rootId ? 1 : b.id == input.rootId ? -1 : U.strcmp(a.id, b.id));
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
