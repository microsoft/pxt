import * as chai from "chai";
import * as child_process from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import * as url from "url";
import * as vm from "vm";
import * as nodeutil from "../../cli/nodeutil";
import * as commandParser from "../../cli/commandparser";

const rimraf: { sync(directory: string): void } = require("rimraf");

interface BumpFlags {
    pr?: boolean;
    nopr?: boolean;
    update?: boolean;
    upload?: boolean;
}

interface BumpOptions {
    kind: "target" | "extension";
    protection?: boolean | "unknown";
    missingCredentials?: boolean;
    failBump?: boolean;
    failPush?: boolean;
    pushGit?: (...args: string[]) => Promise<void>;
}

const sourceFile = ts.createSourceFile("cli.ts", fs.readFileSync(path.resolve("cli", "cli.ts"), "utf8"),
    ts.ScriptTarget.Latest, true);
// Load the real command without initializing unrelated CLI services.
function commandScript(name: string): vm.Script {
    const declaration = sourceFile.statements.find((statement): statement is ts.FunctionDeclaration | ts.ClassDeclaration =>
        (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name);
    if (!declaration) throw new Error(`Cannot find ${name}`);
    return new vm.Script(ts.transpileModule(declaration.getText(sourceFile), {
        compilerOptions: { target: ts.ScriptTarget.ES2017, module: ts.ModuleKind.CommonJS }
    }).outputText + `\n${name};`);
}

const bumpScript = commandScript("bumpAsync");
const staticpkgScript = commandScript("staticpkgAsync");
let staticpkgRegistration: ts.CallExpression;
const findStaticpkgRegistration = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "p.defineCommand") {
        const definition = node.arguments[0];
        if (definition && ts.isObjectLiteralExpression(definition) && definition.properties.some(property =>
            ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "name"
            && ts.isStringLiteral(property.initializer) && property.initializer.text === "staticpkg")) {
            staticpkgRegistration = node;
        }
    }
    ts.forEachChild(node, findStaticpkgRegistration);
};
findStaticpkgRegistration(sourceFile);
if (!staticpkgRegistration) throw new Error("Cannot find staticpkg command registration");
const staticpkgRegistrationScript = new vm.Script(ts.transpileModule(staticpkgRegistration.getText(sourceFile), {
    compilerOptions: { target: ts.ScriptTarget.ES2017 }
}).outputText);

function bumpCommand(options: BumpOptions) {
    const calls: string[] = [];
    const warnings: string[] = [];
    const pushes: string[][] = [];
    const bump = async (version: string, tag = true): Promise<string> => {
        calls.push(tag ? "bump:tagged" : "bump:untagged");
        if (options.failBump) throw new Error("Bump commit failed");
        return "1.0.1";
    };
    const publish = async (args: string[]): Promise<void> => {
        pushes.push(args);
        calls.push(args.includes("--follow-tags") ? "push:tags" : "push:no-tags");
        if (options.failPush) throw new Error("Bump push failed");
        if (options.pushGit) await options.pushGit(...args);
    };
    const color = (value: string) => value;
    const command: (parsed: { flags: BumpFlags }) => Promise<void> = bumpScript.runInNewContext({
        nodeutil: {
            getCurrentBranchNameAsync: async () => "master",
            getGitHubTokenAsync: async () => {
                if (options.missingCredentials) throw new Error("Missing GitHub credentials");
                return "test-token";
            },
            getGitHubUserAsync: async () => "test-user",
            getGitHubOwnerAndRepoAsync: async () => ({ owner: "owner", repo: "repo" }),
            isBranchProtectedAsync: async () => {
                if (options.protection === "unknown") throw new Error("Protection lookup failed");
                return !!options.protection;
            },
            timestamp: () => "test",
            needsGitCleanAsync: async () => { calls.push("clean"); },
            runGitAsync: async (...args: string[]) => {
                if (args[0] === "push") await publish(args);
                else calls.push(`git:${args.join(" ")}`);
            },
            runNpmAsync: async () => { await bump("patch"); },
            npmVersionBumpAsync: bump,
            createBranchAsync: async () => { calls.push("branch"); },
            gitPushAsync: async (tags = true) => publish([
                "push", "--atomic", tags ? "--follow-tags" : "--no-follow-tags", "origin", "HEAD"
            ]),
            createPullRequestAsync: async (request: { base: string; head: string }) => {
                chai.expect(request.base).equals("master");
                chai.expect(request.head).equals("test-user/pxt-bump-test");
                calls.push("pr");
                return "https://github.com/owner/repo/pull/1";
            },
            switchBranchAsync: async () => { calls.push("switch"); }
        },
        fs: { existsSync: (file: string) => file === (options.kind === "target" ? "pxtarget.json" : "pxt.json") },
        pxt: { CONFIG_NAME: "pxt.json" },
        U: { userError: (message: string) => { throw new Error(message); } },
        chalk: { yellow: color, green: Object.assign(color, { underline: color }) },
        console: {
            log: () => { },
            warn: (...messages: string[]) => { warnings.push(messages.join(" ")); }
        },
        justBumpPkgAsync: bump,
        bumpPxtCoreDepAsync: async () => { calls.push("update"); },
        uploadTaggedTargetAsync: async () => { calls.push("upload"); }
    });
    return { run: (flags: BumpFlags = {}) => command({ flags }), calls, warnings, pushes };
}

function staticpkgCommand(options: BumpOptions) {
    const bump = bumpCommand(options);
    const calls: string[] = [];
    const command: (parsed: commandParser.ParsedCommand) => Promise<void> = staticpkgScript.runInNewContext({
        exports: {},
        process: { env: {} },
        forceCloudBuild: false,
        pxt: { log: () => { } },
        rimrafAsync: async () => { calls.push("clear"); },
        bumpAsync: async (parsed?: { flags: BumpFlags }) => bump.run(parsed?.flags),
        internalBuildTargetAsync: async () => { calls.push("build"); },
        internalStaticPkgAsync: async () => { calls.push("package"); }
    });
    const parser = new commandParser.CommandParser();
    staticpkgRegistrationScript.runInNewContext({ p: parser, staticpkgAsync: command });
    return { run: (...args: string[]) => parser.parseCommand(["staticpkg", ...args]), bump, calls };
}

async function expectRejected(promise: Promise<unknown>, message: string): Promise<void> {
    try {
        await promise;
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        chai.expect(error.message).contains(message);
        return;
    }
    throw new Error("Expected the operation to fail");
}

for (const kind of ["target", "extension"] as const) {
    describe(`${kind} bump safety`, () => {
        it("falls back to a tag-free PR when protection cannot be determined", async () => {
            const command = bumpCommand({ kind, protection: "unknown" });
            await command.run();
            chai.expect(command.warnings.join(" ")).contains("Protection lookup failed");
            chai.expect(command.calls).includes("pr");
            chai.expect(command.calls).includes("bump:untagged");
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals(["push:no-tags"]);
        });

        it("uses a tag-free PR for a protected branch", async () => {
            const command = bumpCommand({ kind, protection: true });
            await command.run();
            chai.expect(command.calls).includes("pr");
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals(["push:no-tags"]);
            chai.expect(command.pushes).deep.equals([["push", "--atomic", "--no-follow-tags", "origin", "HEAD"]]);
        });

        it("honors --pr on an unprotected branch", async () => {
            const command = bumpCommand({ kind, protection: false });
            await command.run({ pr: true });
            chai.expect(command.calls).includes("pr");
            chai.expect(command.calls).includes("bump:untagged");
        });

        it("honors explicit --nopr when protection cannot be determined", async () => {
            const command = bumpCommand({ kind, protection: "unknown" });
            await command.run({ pr: true, nopr: true });
            chai.expect(command.calls).not.includes("pr");
            chai.expect(command.calls).includes("bump:tagged");
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals(["push:tags"]);
        });

        it("pushes a direct bump atomically without overriding Git's configured destination", async () => {
            const command = bumpCommand({ kind, protection: false });
            await command.run();
            chai.expect(command.calls).not.includes("pr");
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals(["push:tags"]);
            chai.expect(command.pushes).deep.equals([["push", "--atomic", "--follow-tags"]]);
        });

        it("does not push after the local bump commit fails", async () => {
            const command = bumpCommand({ kind, protection: false, failBump: true });
            await expectRejected(command.run(), "Bump commit failed");
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals([]);
        });

        it("propagates a rejected push without retrying or uploading", async () => {
            const command = bumpCommand({ kind, protection: false, failPush: true });
            await expectRejected(command.run(kind === "target" ? { upload: true } : {}), "Bump push failed");
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals(["push:tags"]);
            chai.expect(command.calls).not.includes("upload");
        });

        it("fails before changing the repository if it cannot prepare a PR", async () => {
            const command = bumpCommand({ kind, missingCredentials: true });
            await expectRejected(command.run(), "Unable to prepare a bump pull request");
            chai.expect(command.calls).deep.equals([]);
        });

        it("still permits explicit --nopr without GitHub API credentials", async () => {
            const command = bumpCommand({ kind, missingCredentials: true });
            await command.run({ nopr: true });
            chai.expect(command.calls.filter(call => call.startsWith("push:"))).deep.equals(["push:tags"]);
        });
    });
}

describe("target dependency bump", () => {
    it("does not push tags with the preliminary dependency commit", async () => {
        const command = bumpCommand({ kind: "target", protection: false });
        await command.run({ update: true });
        chai.expect(command.calls).deep.equals([
            "git:pull", "update", "push:no-tags", "bump:tagged", "push:tags"
        ]);
        chai.expect(command.pushes).deep.equals([
            ["push", "--atomic", "--no-follow-tags"],
            ["push", "--atomic", "--follow-tags"]
        ]);
    });
});

describe("staticpkg bump options", () => {
    it("accepts and forwards --nopr to bump without GitHub API credentials", async () => {
        const command = staticpkgCommand({ kind: "target", missingCredentials: true });
        await command.run("--bump", "--nopr");
        chai.expect(command.bump.calls).includes("bump:tagged");
        chai.expect(command.bump.calls).not.includes("pr");
        chai.expect(command.bump.pushes).deep.equals([["push", "--atomic", "--follow-tags"]]);
        chai.expect(command.calls).deep.equals(["clear", "build", "package"]);
    });

    it("keeps the safe default when --nopr is not supplied", async () => {
        const command = staticpkgCommand({ kind: "target", missingCredentials: true });
        await expectRejected(command.run("--bump"), "Unable to prepare a bump pull request");
        chai.expect(command.bump.calls).deep.equals([]);
        chai.expect(command.calls).deep.equals(["clear"]);
    });

    it("still uses a tag-free PR for protected branches by default", async () => {
        const command = staticpkgCommand({ kind: "target", protection: true });
        await command.run("--bump");
        chai.expect(command.bump.calls).includes("pr");
        chai.expect(command.bump.calls).includes("bump:untagged");
        chai.expect(command.calls).deep.equals(["clear", "build", "package"]);
    });

    it("does not bump when --nopr is supplied without --bump", async () => {
        const command = staticpkgCommand({ kind: "target", missingCredentials: true });
        await command.run("--nopr");
        chai.expect(command.bump.calls).deep.equals([]);
        chai.expect(command.calls).deep.equals(["clear", "build", "package"]);
    });
});

describe("emergency native build bypass", () => {
    let directory: string;
    let base: string;
    const git = (...args: string[]): string => child_process.execFileSync("git", args, {
        cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    const commit = () => {
        git("add", "-A");
        git("commit", "-m", "Update fixture");
    };
    const bypass = (env: NodeJS.ProcessEnv, cwd = directory) => {
        const warnings: string[] = [];
        const run: () => Promise<boolean> = commandScript("shouldSkipNativeBuildAsync").runInNewContext({
            pxt: { packageUtils: pxt.packageUtils, warn: (message: string) => warnings.push(message), log: () => {} },
            U: pxt.Util, path, process: { env },
            nodeutil: {
                targetDir: cwd,
                readJson: nodeutil.readJson,
                spawnWithPipeAsync: nodeutil.spawnWithPipeAsync
            }
        });
        return { run, warnings };
    };

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "pxt-native-bypass-"));
        git("init", "--initial-branch=main");
        git("config", "user.name", "PXT tests");
        git("config", "user.email", "pxt-tests@example.com");
        git("config", "commit.gpgsign", "false");
        git("config", "core.hooksPath", path.join(directory, "unused-hooks"));
        fs.mkdirSync(path.join(directory, "libs"));
        fs.mkdirSync(path.join(directory, "libs", "core"));
        fs.writeFileSync(path.join(directory, "libs", "core", "Makefile"), "# original make");
        fs.writeFileSync(path.join(directory, "libs", "core", "part.mk"), "# original fragment");
        fs.writeFileSync(path.join(directory, "main.ts"), "let value = 0;");
        commit();
        base = git("rev-parse", "HEAD");
    });

    afterEach(() => rimraf.sync(directory));

    it("does not inspect Git without an explicit opt-in", async () => {
        for (const enabled of [undefined, "0"]) {
            const command = bypass({ PXT_SKIP_NATIVE_BUILD: enabled, PXT_NATIVE_BUILD_BASE: "unavailable" });
            chai.expect(await command.run()).equals(false);
            chai.expect(command.warnings).deep.equals([]);
        }
    });

    it("keeps native builds enabled for unchanged files and source-only commits", async () => {
        const command = bypass({ PXT_SKIP_NATIVE_BUILD: "1", PXT_NATIVE_BUILD_BASE: base });
        chai.expect(await command.run()).equals(false);
        fs.writeFileSync(path.join(directory, "main.ts"), "let value = 1;");
        commit();
        chai.expect(await command.run()).equals(false);
        chai.expect(command.warnings).deep.equals([]);
    });

    it("warns before bypassing native builds for committed script changes", async () => {
        fs.writeFileSync(path.join(directory, "libs", "core", "Makefile"), "# changed make");
        commit();
        const command = bypass({ PXT_SKIP_NATIVE_BUILD: "1", PXT_NATIVE_BUILD_BASE: base });
        chai.expect(await command.run()).equals(true);
        chai.expect(command.warnings.length).equals(1);
        chai.expect(command.warnings[0]).contains("SKIPPING NATIVE BUILDS");
        chai.expect(command.warnings[0]).contains("libs/core/Makefile");
        chai.expect(command.warnings[0]).contains("Validate these changes locally");
    });

    it("detects added and deleted scripts, including scripts renamed to non-build files", async () => {
        fs.renameSync(path.join(directory, "libs", "core", "Makefile"), path.join(directory, "build.txt"));
        fs.unlinkSync(path.join(directory, "libs", "core", "part.mk"));
        fs.writeFileSync(path.join(directory, "sdkconfig.defaults"), "# new config");
        commit();
        const command = bypass({ PXT_SKIP_NATIVE_BUILD: "1", PXT_NATIVE_BUILD_BASE: base });
        chai.expect(await command.run()).equals(true);
        for (const filename of ["libs/core/Makefile", "libs/core/part.mk", "sdkconfig.defaults"])
            chai.expect(command.warnings[0]).contains(filename);
        chai.expect(command.warnings[0]).not.contains("build.txt");
    });

    it("fails closed for invalid opt-ins or unavailable comparison bases", async () => {
        await expectRejected(bypass({ PXT_SKIP_NATIVE_BUILD: "true" }).run(), "must be 1");
        await expectRejected(bypass({ PXT_SKIP_NATIVE_BUILD: "1" }).run(), "requires PXT_NATIVE_BUILD_BASE");
        const command = bypass({ PXT_SKIP_NATIVE_BUILD: "1", PXT_NATIVE_BUILD_BASE: "unavailable" });
        await expectRejected(command.run(), "rev-parse");
        chai.expect(command.warnings).deep.equals([]);
    });

    it("uses an available GitHub comparison base without fetching", async () => {
        fs.writeFileSync(path.join(directory, "libs", "core", "Makefile"), "# changed make");
        commit();
        const eventPath = path.join(directory, "event.json");
        fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { base: { sha: base } } }));
        const command = bypass({ PXT_SKIP_NATIVE_BUILD: "1", GITHUB_EVENT_PATH: eventPath });
        chai.expect(await command.run()).equals(true);
        chai.expect(command.warnings[0]).contains("libs/core/Makefile");
    });

    for (const event of ["pull_request", "push"]) {
        it(`fetches the ${event} comparison base for a shallow GitHub Actions checkout`, async () => {
            fs.writeFileSync(path.join(directory, "libs", "core", "Makefile"), "# changed make");
            commit();
            const remote = path.join(directory, "remote");
            const checkout = path.join(directory, "checkout");
            git("clone", "--bare", ".", remote);
            git("clone", "--depth=1", url.pathToFileURL(remote).toString(), checkout);
            const eventPath = path.join(directory, "event.json");
            fs.writeFileSync(eventPath, JSON.stringify(
                event == "pull_request" ? { pull_request: { base: { sha: base } } } : { before: base }
            ));
            const command = bypass({ PXT_SKIP_NATIVE_BUILD: "1", GITHUB_EVENT_PATH: eventPath }, checkout);
            chai.expect(await command.run()).equals(true);
            chai.expect(command.warnings[0]).contains("libs/core/Makefile");
        });
    }
});

describe("target bundle preparation", () => {
    it("identifies library roots by their target source directories", () => {
        const targetDir = path.resolve("test-target");
        let cwd = path.join(targetDir, "libs", "hw---first");
        const realPaths: pxt.Map<string> = {
            [path.join(targetDir, "libs", "hw---first")]: cwd,
            [path.join(targetDir, "libs", "hw---second")]: path.resolve("linked-target", "hw---second"),
            [path.join(targetDir, "libs", "radio")]: path.join(targetDir, "libs", "radio"),
            [path.join(targetDir, "node_modules", "pxt-common-packages", "libs", "core")]:
                path.join(targetDir, "node_modules", "pxt-common-packages", "libs", "core"),
            [path.join(targetDir, "libs", "core")]: path.join(targetDir, "libs", "core"),
            [path.join(targetDir, "libs", "sampleprj")]: path.join(targetDir, "libs", "sampleprj")
        };
        const getLocalBundleId: () => string = commandScript("getLocalBundleId").runInNewContext({
            pxt: {
                appTarget: { bundleddirs: ["libs/radio", "libs/sampleprj", "node_modules/pxt-common-packages/libs/core"] },
                getUnpatchedAppTarget: () => ({ bundleddirs: ["libs/missing", "libs/hw---first", "libs/hw---second"] })
            },
            getBundledPackageOverridePath: commandScript("getBundledPackageOverridePath").runInNewContext({
                nodeutil: { targetDir }, path
            }),
            U: pxt.Util,
            nodeutil: { targetDir },
            path,
            process: { cwd: () => cwd },
            fs: {
                existsSync: (directory: string) => Object.prototype.hasOwnProperty.call(realPaths, directory),
                realpathSync: (directory: string) => realPaths[directory] || directory
            }
        });
        chai.expect(getLocalBundleId()).equals("hw---first");
        cwd = realPaths[path.join(targetDir, "libs", "hw---second")];
        chai.expect(getLocalBundleId()).equals("hw---second");
        cwd = path.join(targetDir, "libs", "radio");
        chai.expect(getLocalBundleId()).equals("radio");
        cwd = path.join(targetDir, "libs", "core");
        chai.expect(getLocalBundleId()).equals("core");
        cwd = path.join(targetDir, "node_modules", "pxt-common-packages", "libs", "core");
        chai.expect(getLocalBundleId()).equals("core");
        cwd = path.resolve("projects", "radio");
        chai.expect(getLocalBundleId()).equals(undefined);
        cwd = path.join(targetDir, "libs", "sampleprj");
        chai.expect(getLocalBundleId()).equals(undefined);
    });

    it("passes canonical library IDs from target iteration independently of package names", async () => {
        const targetDir = path.resolve("test-target");
        let cwd = targetDir;
        class RootHost {
            constructor(private readonly rootLibraryId?: string) {}
            getBundledPackageId(pkg: pxt.Package): string | undefined {
                return pkg.level == 0 ? this.rootLibraryId : undefined;
            }
        }
        const forEach: (
            callback: (pkg: pxt.MainPackage, directory: string) => Promise<void>, includeProjects: boolean
        ) => Promise<void> = commandScript("forEachBundledPkgAsync").runInNewContext({
            pxt: {
                appTarget: { bundleddirs: ["libs/hw---first", "libs/hw---second"] },
                MainPackage: pxt.MainPackage,
                debug: () => {}
            },
            Host: RootHost,
            getBundledPackageOverridePath: commandScript("getBundledPackageOverridePath").runInNewContext({
                nodeutil: { targetDir }, path
            }),
            mainPkg: undefined,
            nodeutil: { targetDir, allFiles: () => ["libs/sampleprj"] },
            path,
            U: pxt.Util,
            process: { cwd: () => cwd, chdir: (directory: string) => { cwd = directory; } }
        });
        const identities: (string | undefined)[] = [];
        await forEach(async pkg => { identities.push(pkg.host().getBundledPackageId?.(pkg)); }, true);
        chai.expect(identities).deep.equals(["hw---first", "hw---second", undefined]);
        chai.expect(cwd).equals(targetDir);
    });

    it("loads bundled targets without test-only dependencies", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        const previousPackagesConfig = pxt.packagesConfigAsync;
        let installed = false;
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "library", files: [], dependencies: {}, testFiles: ["test.ts"],
                testDependencies: { optional: "*" }
            }),
            "test.ts": "// tests",
            "pxt_modules/optional/pxt.json": JSON.stringify({ name: "optional", files: [], dependencies: {} })
        };
        const host: pxt.Host = {
            readFile: (pkg, filename) => pkg.id == "this" ? files[filename] :
                installed ? files["pxt_modules/" + pkg.id + "/" + filename] : undefined,
            writeFile: () => {},
            downloadPackageAsync: async () => { throw new Error("Unexpected package download"); },
            getHexInfoAsync: async () => { throw new Error("Unexpected native compilation"); },
            cacheStoreAsync: async () => {},
            cacheGetAsync: async () => undefined
        };
        const stop = new Error("Finished target loading");
        try {
            pxt.appTargetVariant = undefined;
            pxt.packagesConfigAsync = async () => ({});
            pxt.setAppTarget({
                id: "test", name: "Test", corepkg: "core", bundleddirs: [],
                bundledpkgs: { optional: { "pxt.json": files["pxt_modules/optional/pxt.json"] } },
                compile: { isNative: false, hasHex: false, switches: {} },
                appTheme: {}, blocksprj: undefined, tsprj: undefined, versions: { target: "1.0.0" }
            });
            const pkg = new pxt.MainPackage(host);
            const command: (native: boolean, sha: string) => Promise<void> =
                commandScript("testForBuildTargetAsync").runInNewContext({
                    mainPkg: pkg,
                    copyCommonFiles: () => { throw stop; }
                });
            await expectRejected(command(false, undefined), stop.message);
            chai.expect(pkg.resolveDep("optional")).equals(null);
            installed = true;
            const project = new pxt.MainPackage(host);
            await project.loadAsync();
            chai.expect(project.resolveDep("optional").isLoaded).equals(true);
            chai.expect(project.getFiles()).includes("test.ts");
        } finally {
            pxt.packagesConfigAsync = previousPackagesConfig;
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    const buildTargetWithCloud = async (entry: string, bypassNative = false): Promise<void> => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        const previousGetHexInfo = pxt.hexloader.getHexInfoAsync;
        let cloudCalls = 0;
        let tutorialCacheCalls = 0;
        const bundle: pxt.Map<pxt.Map<string>> = {
            core: {
                "pxt.json": JSON.stringify({
                    name: "core", binaryonly: true, files: ["core.c", "shims.d.ts", "dal.d.ts", "Makefile"],
                    dependencies: { support: "*" }
                }),
                "core.c": "// core", "Makefile": "# make"
            },
            support: {
                "pxt.json": JSON.stringify({ name: "support", files: ["support.mk"], dependencies: {} }),
                "support.mk": "# support"
            }
        };
        const target: pxt.TargetBundle = {
            id: "test", name: "Test", corepkg: "core", bundleddirs: ["libs/core", "libs/support"], bundledpkgs: {},
            compile: { isNative: false, hasHex: true, switches: {} },
            compileService: { serviceId: "test", gittag: "v1", buildEngine: "dockermake" },
            cacheusedblocksdirs: ["tutorials"],
            appTheme: {}, blocksprj: undefined, tsprj: undefined, versions: { target: "1.0.0" }
        };
        if (bypassNative) target.simulator = { dynamicBoardDefinition: true };
        const stop = new Error("Finished native setup");
        const noop = () => {};
        const context = vm.createContext({
            pxt, U: pxt.Util, path, process: { cwd: process.cwd, env: {} },
            exports: {},
            dirsToWatch: [],
            mainPkg: undefined,
            forceBuild: false, forceLocalBuild: false, forceCloudBuild: entry == "buildtarget",
            useCompileServiceDocker: false,
            shouldSkipNativeBuildAsync: async () => bypassNative,
            readLocalPxTarget: () => target,
            readJson: () => ({ name: "pxt-test", version: "1.0.0" }),
            parseHwVariant: (): string | undefined => undefined,
            updateDefaultProjects: noop, updateTOC: noop, updateColorThemes: noop,
            lintJSONInDirectory: noop,
            ciBuildInfoAsync: async () => ({ ci: "githubactions", branch: "test", pullRequest: true }),
            simDir: () => "sim",
            fs: {
                existsSync: () => false,
                readFileSync: () => { throw new Error("No offline hex cache"); }
            },
            nodeutil: {
                targetDir: process.cwd(),
                mkdirP: noop,
                readPkgConfig: (): pxt.PackageConfig => ({
                    name: "core", files: [], dependencies: {}, core: true, additionalFilePaths: []
                })
            },
            buildWebStringsAsync: async () => {},
            internalGenDocsAsync: async () => {
                chai.expect(pxt.getUnpatchedAppTarget().bundledpkgs).deep.equals(bundle);
                bundle.core["shims.d.ts"] = "// regenerated declarations";
                bundle.core["dal.d.ts"] = "declare const enum DAL {\n VALUE = 1,\n}";
            },
            forEachBundledPkgAsync: async (callback: (
                pkg: Pick<pxt.MainPackage, "filesToBePublishedAsync">, directory: string
            ) => Promise<void>) => {
                for (const id of ["core", "support"]) {
                    await callback({
                        filesToBePublishedAsync: async (allowPrivate, external, includeBuildFiles, allowMissingGeneratedFiles) => {
                            chai.expect(includeBuildFiles).equals(true);
                            chai.expect(allowMissingGeneratedFiles).equals(bundle.core["shims.d.ts"] == null);
                            chai.expect(pxt.getUnpatchedAppTarget().bundledpkgs).deep.equals({});
                            return bundle[id];
                        }
                    }, "libs/" + id);
                }
            },
            internalCacheUsedBlocksAsync: async (skipNativeBuild: boolean) => {
                tutorialCacheCalls++;
                chai.expect(skipNativeBuild).equals(bypassNative);
                throw stop;
            },
            testForBuildTargetAsync: async (useNative: boolean, _sha: string, skipNativeBuild: boolean) => {
                chai.expect(useNative).equals(true);
                chai.expect(skipNativeBuild).equals(bypassNative);
                const snapshot = pxt.getUnpatchedAppTarget();
                chai.expect(snapshot.bundledpkgs).deep.equals(bundle);
                chai.expect(snapshot.bundledpkgs.core["shims.d.ts"]).equals("// regenerated declarations");
                const files: pxt.Map<string> = {
                    ...bundle.core,
                    "pxt_modules/support/pxt.json": bundle.support["pxt.json"]
                };
                const Host: new (id: string) => pxt.Host = context.Host;
                const host = new Host("core");
                host.readFile = (pkg, filename) =>
                    files[(pkg.id == "this" ? "" : "pxt_modules/" + pkg.id + "/") + filename];
                host.writeFile = noop;
                const pkg = new pxt.MainPackage(host);
                pkg.isLoaded = true;
                pkg.ignoreTests = true;
                pkg.loadConfig(true);
                const support = new pxt.Package("support", "embed:support", pkg, pkg, "support");
                pkg.deps.support = support;
                support.isLoaded = true;
                support.loadConfig(true);
                context.mainPkg = pkg;
                const options = await pkg.getCompileOptionsAsync({
                    ...pkg.getTargetOptions(), isNative: useNative && !skipNativeBuild, keepCppFiles: true
                });
                chai.expect(options.extinfo.generatedFiles["/Makefile"]).equals("# make");
                chai.expect(options.extinfo.generatedFiles["/support.mk"]).equals("# support");
                if (bypassNative) {
                    chai.expect(options.extinfo.hexinfo).equals(null);
                    return { options };
                }
                chai.expect(options.extinfo.hexinfo.hex).deep.equals([":cloud"]);
                throw stop;
            }
        });
        context.checkNativeBuildContext = commandScript("checkNativeBuildContext").runInContext(context);
        context.Host = commandScript("Host").runInContext(context);
        context.parseBuildInfo = commandScript("parseBuildInfo").runInContext(context);
        context.internalBuildTargetAsync = commandScript("buildTargetCoreAsync").runInContext(context);
        const command: () => Promise<void> =
            commandScript(entry == "buildtarget" ? "buildTargetAsync" : "ciAsync").runInContext(context);
        let error: Error;
        try {
            pxt.appTargetVariant = undefined;
            pxt.setAppTarget(target);
            pxt.hexloader.getHexInfoAsync = async (_host, info) => {
                cloudCalls++;
                chai.expect(context.forceLocalBuild).equals(false);
                chai.expect(context.forceCloudBuild).equals(true);
                const request = JSON.parse(
                    Buffer.from(info.projectCompileData, "base64").toString("utf8")
                ) as pxt.cpp.CompileExtProjectReq;
                chai.expect(request.packages[request.rootId].bundleId).equals("core");
                chai.expect(request.packages[request.rootId].files.Makefile).equals(undefined);
                chai.expect(request.packages.support.files["support.mk"]).equals(undefined);
                const result = pxt.cpp.getExtensionInfo(request, pxt.getUnpatchedAppTarget(), request.variant, {
                    cache: {}, logger: { debug: noop, log: noop },
                    perf: { measureStart: noop, measureEnd: noop }
                }, request.compileSwitches);
                chai.expect(result.sha).equals(info.sha);
                chai.expect(result.compileData).equals(info.compileData);
                return { hex: [":cloud"] };
            };
            await command();
        } catch (e) {
            error = e;
        } finally {
            pxt.hexloader.getHexInfoAsync = previousGetHexInfo;
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
        chai.expect(error).equals(stop);
        chai.expect(cloudCalls).equals(bypassNative ? 0 : 1);
        chai.expect(tutorialCacheCalls).equals(bypassNative ? 1 : 0);
    };

    for (const entry of ["buildtarget", "githubactions"]) {
        it(`refreshes bundled libraries before cloud native compilation during ${entry}`, () => buildTargetWithCloud(entry));
        it(`bypasses native compilation and HEX cache generation during ${entry}, including tutorial caching`,
            () => buildTargetWithCloud(entry, true));
    }

    for (const language of ["typescript", "python"]) {
        for (const skipNativeBuild of [false, true]) {
            it(`caches ${language} tutorial blocks with native builds ${skipNativeBuild ? "disabled" : "enabled"}`, async () => {
                const targets: boolean[] = [];
                const command: (skipNativeBuild?: boolean) => Promise<pxt.Map<pxt.BuiltTutorialInfo>> =
                    commandScript("internalCacheUsedBlocksAsync").runInNewContext({
                        U: pxt.Util, path,
                        pxt: {
                            ...pxt,
                            appTarget: { cacheusedblocksdirs: ["tutorials"] },
                            github: {},
                            log: () => {},
                            tutorial: { parseTutorial: () => ({ language, code: ["test()"] }) },
                            gallery: { parsePackagesFromMarkdown: () => ({}) },
                            BrowserUtils: { getTutorialCodeHash: () => "hash" },
                            py: { py2ts: () => ({ outfiles: { "snippet_0.ts": "namespace tutorial {\ntest()\n}" } }) },
                            MainPackage: class {
                                async installAllAsync(): Promise<void> {}
                                getTargetOptions(): pxtc.CompileTarget {
                                    return { isNative: true, hasHex: true, switches: {} };
                                }
                                async getCompileOptionsAsync(target = this.getTargetOptions()): Promise<pxtc.CompileOptions> {
                                    targets.push(target.isNative);
                                    return { target, sourceFiles: [], fileSystem: {} };
                                }
                            }
                        },
                        pxtc: {
                            compile: () => ({ ast: {} }),
                            getApiInfo: () => ({ byQName: {} }),
                            getTSProgram: () => ({}),
                            decompileSnippets: () => ['<block type="test_block"></block>']
                        },
                        nodeutil: {
                            targetDir: ".",
                            allFiles: () => ["docs/tutorials/example.md"],
                            resolveMd: () => "# Example"
                        },
                        SnippetHost: class {},
                        readBlocksprjConfig: () => ({}),
                        mergeCorePackage: () => ({})
                    });
                const result = await command(skipNativeBuild ? true : undefined);
                chai.expect(targets).deep.equals([!skipNativeBuild]);
                chai.expect(result.hash.usedBlocks).deep.equals({ test_block: 1 });
            });
        }
    }

    it("still reports compiler failures when native builds and API caching are disabled", async () => {
        let compilations = 0;
        const command: (native: boolean, sha: string, skipNative: boolean) => Promise<void> =
            commandScript("testForBuildTargetAsync").runInNewContext({
                U: pxt.Util,
                mainPkg: {
                    loadAsync: async () => {},
                    getTargetOptions: () => ({ hasHex: true, isNative: true }),
                    getCompileOptionsAsync: async (target: pxtc.CompileTarget) => ({ target, fileSystem: {} })
                },
                pxt: {
                    appTarget: { versions: { pxt: "1.0.0" }, appTheme: { disableAPICache: true } }
                },
                pxtc: {
                    U: pxt.Util,
                    compile: (opts: pxtc.CompileOptions): Pick<pxtc.CompileResult, "success" | "diagnostics"> => {
                        compilations++;
                        chai.expect(opts.target.isNative).equals(false);
                        return { success: false, diagnostics: [] };
                    }
                },
                copyCommonFiles: () => {}, setBuildEngine: () => {}, reportDiagnostics: () => {}
            });
        await expectRejected(command(true, undefined, true), "Compiler test failed");
        chai.expect(compilations).equals(1);
    });

    it("uses only the saved root library scripts and leaves the target unchanged", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        try {
            for (const saved of [false, true]) {
                const files: pxt.Map<string> = {
                    "pxt.json": JSON.stringify({
                        name: "hw", binaryonly: true, dependencies: {},
                        files: ["source.cpp", "shims.d.ts", "enums.d.ts", "Makefile", "part.mk", "conditional.mk"],
                        fileDependencies: { "conditional.mk": "feature" }
                    }),
                    "source.cpp": "namespace test {\n/** Test function. */\n//% block\nvoid run() {}\n}\n",
                    "Makefile": "# local make",
                    "part.mk": "# local fragment",
                    "conditional.mk": "# conditional fragment"
                };
                const target: pxt.TargetBundle = {
                    id: "test", name: "Test", corepkg: "core", bundleddirs: ["libs/hw---first"], bundledpkgs: {},
                    compile: { isNative: false, hasHex: false, switches: {} },
                    compileService: { serviceId: "test", gittag: "v1", buildEngine: "dockermake" },
                    appTheme: {}, blocksprj: undefined, tsprj: undefined, versions: { target: "1.0.0" }
                };
                if (saved) {
                    target.bundledpkgs["hw---first"] = {
                        "pxt.json": files["pxt.json"], "Makefile": "# old make", "part.mk": "# old fragment"
                    };
                    const variant: pxt.TargetBundle = pxt.Util.clone(target);
                    variant.compile.switches.profile = true;
                    variant.bundledpkgs["hw---first"]["Makefile"] = "# variant make";
                    target.variants = { board: variant };
                }
                pxt.appTargetVariant = saved ? "board" : undefined;
                pxt.setAppTarget(target);
                pxt.reloadAppTargetVariant();
                const snapshot = JSON.stringify(pxt.getUnpatchedAppTarget());
                const host: pxt.Host = {
                    getBundledPackageId: pkg => pkg.level == 0 ? "hw---first" : undefined,
                    readFile: (_pkg, filename) => files[filename],
                    writeFile: (_pkg, filename, content) => { files[filename] = content; },
                    downloadPackageAsync: async () => { throw new Error("Unexpected package download"); },
                    getHexInfoAsync: async () => undefined,
                    cacheStoreAsync: async () => {},
                    cacheGetAsync: async () => undefined
                };
                const pkg = new pxt.MainPackage(host);
                pkg.isLoaded = true;
                pkg.loadConfig(true);
                if (!saved) {
                    await expectRejected(pkg.getCompileOptionsAsync(), "not in the target bundle");
                    continue;
                }
                const first = await pkg.getCompileOptionsAsync({
                    ...pkg.getTargetOptions(), isNative: true, keepCppFiles: true
                });
                chai.expect(first.extinfo.generatedFiles["/Makefile"]).equals("# variant make");
                chai.expect(first.extinfo.generatedFiles["/part.mk"]).equals("# old fragment");
                chai.expect(first.extinfo.generatedFiles["/conditional.mk"]).equals(undefined);
                chai.expect(files["shims.d.ts"]).contains("function run()");
                files["Makefile"] = "# updated local make";
                files["part.mk"] = "# updated local fragment";
                const second = await pkg.getCompileOptionsAsync({
                    ...pkg.getTargetOptions(), isNative: true, keepCppFiles: true
                });
                chai.expect(second.extinfo.generatedFiles["/Makefile"]).equals("# variant make");
                chai.expect(second.extinfo.generatedFiles["/part.mk"]).equals("# old fragment");
                chai.expect(second.extinfo.sha).equals(first.extinfo.sha);
                chai.expect(second.extinfo.projectCompileData).equals(first.extinfo.projectCompileData);
                chai.expect(second.extinfo.generatedFiles["/pxtapp/pxtconfig.h"].includes("#define PXT_PROFILE 1")).equals(saved);
                chai.expect(JSON.stringify(pxt.getUnpatchedAppTarget())).equals(snapshot);
                const request = JSON.parse(
                    Buffer.from(second.extinfo.projectCompileData, "base64").toString("utf8")
                ) as pxt.cpp.CompileExtProjectReq;
                chai.expect(request.packages[request.rootId].bundleId).equals("hw---first");
                for (const filename of ["Makefile", "part.mk", "conditional.mk"])
                    chai.expect(request.packages[request.rootId].files[filename], filename).equals(undefined);
                delete files["conditional.mk"];
                await pkg.getCompileOptionsAsync();

                delete files["part.mk"];
                await pkg.getCompileOptionsAsync();
                host.getBundledPackageId = () => undefined;
                const project = await pkg.getCompileOptionsAsync({
                    ...pkg.getTargetOptions(), isNative: true, keepCppFiles: true
                });
                chai.expect(project.extinfo.generatedFiles["/Makefile"]).equals(undefined);
                chai.expect(project.extinfo.generatedFiles["/part.mk"]).equals(undefined);
                chai.expect(project.extinfo.extensionFiles["/pxtapp/this/source.cpp"]).equals(files["source.cpp"]);
            }
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("serializes verified local dependency identities without refreshing bundled scripts", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        const targetDir = path.resolve("test-target");
        const projectDir = path.join(targetDir, "libs", "project");
        const libraryDir = path.join(targetDir, "libs", "board---first");
        const linkedDir = path.join(targetDir, "libs", "linked-board");
        const untrustedDir = path.join(targetDir, "untrusted", "board---first");
        const realPaths: pxt.Map<string> = {
            [projectDir]: projectDir, [libraryDir]: libraryDir,
            [linkedDir]: libraryDir, [untrustedDir]: untrustedDir
        };
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", binaryonly: true, files: [],
                dependencies: { board: "file:../linked-board", untrusted: "file:../../untrusted/board---first", feature: "*" }
            }),
            "pxt_modules/board/pxt.json": JSON.stringify({
                name: "board", dependencies: {}, files: ["source.cpp", "Makefile", "part.mk", "optional.mk"],
                testFiles: ["test.mk"], fileDependencies: { "optional.mk": "!feature---board" }
            }),
            "pxt_modules/board/source.cpp": "// local source",
            "pxt_modules/board/Makefile": "# make",
            "pxt_modules/board/part.mk": "# local fragment",
            "pxt_modules/untrusted/pxt.json": JSON.stringify({
                name: "untrusted", dependencies: {}, files: ["untrusted.c", "part.mk"]
            }),
            "pxt_modules/untrusted/untrusted.c": "// untrusted native source",
            "pxt_modules/untrusted/part.mk": "# untrusted build file",
            "pxt_modules/feature/pxt.json": JSON.stringify({
                name: "feature---board", dependencies: {}, files: []
            })
        };
        const target: pxt.TargetBundle = {
            id: "test", name: "Test", corepkg: "core", bundleddirs: ["libs/board---first"],
            bundledpkgs: {
                board: { "pxt.json": files["pxt_modules/board/pxt.json"], "Makefile": "# generic" },
                "board---first": {
                    "pxt.json": files["pxt_modules/board/pxt.json"], "Makefile": "# make", "part.mk": "# old fragment"
                }
            },
            compile: { isNative: false, hasHex: false, switches: {} },
            compileService: { serviceId: "test", gittag: "v1", buildEngine: "dockermake" },
            appTheme: {}, blocksprj: undefined, tsprj: undefined, versions: { target: "1.0.0" }
        };
        const other = pxt.Util.clone(target);
        other.id = "other";
        target.variants = { other };
        const getLocalBundleId: (directory: string) => string =
            commandScript("getLocalBundleId").runInNewContext({
                pxt, U: pxt.Util, path, process: { cwd: () => projectDir },
                nodeutil: { targetDir },
                fs: {
                    existsSync: (directory: string) => Object.prototype.hasOwnProperty.call(realPaths, directory),
                    realpathSync: (directory: string) => realPaths[directory]
                },
                getBundledPackageOverridePath: commandScript("getBundledPackageOverridePath").runInNewContext({
                    nodeutil: { targetDir }, path
                })
            });
        const Host: { prototype: { getBundledPackageId(pkg: pxt.Package): string | undefined } } =
            commandScript("Host").runInNewContext({ pxt, U: pxt.Util, path, getLocalBundleId });
        try {
            pxt.appTargetVariant = undefined;
            pxt.setAppTarget(target);
            const snapshot = JSON.stringify(pxt.getUnpatchedAppTarget());
            const host: pxt.Host & { resolve(pkg: pxt.Package, filename: string): string } = {
                getBundledPackageId: pkg => Host.prototype.getBundledPackageId.call(host, pkg),
                resolve: (pkg, filename) => path.resolve(projectDir, pkg.verArgument(), filename),
                readFile: (pkg, filename) => files[(pkg.id == "this" ? "" : "pxt_modules/" + pkg.id + "/") + filename],
                writeFile: () => {},
                getHexInfoAsync: async () => undefined,
                downloadPackageAsync: async () => { throw new Error("Unexpected package download"); },
                cacheGetAsync: async () => undefined, cacheStoreAsync: async () => {}
            };
            const pkg = new pxt.MainPackage(host);
            pkg.isLoaded = true;
            pkg.ignoreTests = true;
            pkg.loadConfig(true);
            for (const id of Object.keys(pkg.config.dependencies)) {
                const dep = new pxt.Package(id, pkg.config.dependencies[id], pkg, pkg, id);
                pkg.deps[id] = dep;
                dep.isLoaded = true;
                dep.loadConfig(true);
            }
            chai.expect(host.getBundledPackageId(pkg)).equals(undefined);
            chai.expect(host.getBundledPackageId(pkg.resolveDep("board"))).equals("board---first");
            chai.expect(host.getBundledPackageId(pkg.resolveDep("untrusted"))).equals(undefined);
            const options = { ...pkg.getTargetOptions(), isNative: true, keepCppFiles: true };
            const first = await pkg.getCompileOptionsAsync(options);
            chai.expect(first.extinfo.onlyPublic).equals(false);
            chai.expect(first.extinfo.generatedFiles["/Makefile"]).equals("# make");
            chai.expect(first.extinfo.generatedFiles["/part.mk"]).equals("# old fragment");
            files["pxt_modules/board/part.mk"] = "# updated local fragment";
            const second = await pkg.getCompileOptionsAsync(options);
            chai.expect(second.extinfo.onlyPublic).equals(false);
            chai.expect(second.extinfo.sha).equals(first.extinfo.sha);
            chai.expect(second.extinfo.generatedFiles["/part.mk"]).equals("# old fragment");
            chai.expect(JSON.stringify(pxt.getUnpatchedAppTarget())).equals(snapshot);
            const request = JSON.parse(
                Buffer.from(second.extinfo.projectCompileData, "base64").toString("utf8")
            ) as pxt.cpp.CompileExtProjectReq;
            chai.expect(request.packages.board.source.version).equals("file:../linked-board");
            chai.expect(request.packages.board.bundleId).equals("board---first");
            chai.expect(request.packages.board.files["part.mk"]).equals(undefined);
            chai.expect(request.packages.untrusted.files["part.mk"]).equals(undefined);
            const backend = pxt.cpp.getExtensionInfo(request, target, request.variant, {
                cache: {}, logger: { debug: () => {}, log: () => {} },
                perf: { measureStart: () => {}, measureEnd: () => {} }
            }, request.compileSwitches);
            chai.expect(backend.generatedFiles["/part.mk"]).equals("# old fragment");
            chai.expect(backend.onlyPublic).equals(false);
            chai.expect(backend.compileData).equals(second.extinfo.compileData);
            chai.expect(backend.sha).equals(second.extinfo.sha);
            files["pxt_modules/board/source.cpp"] = "// changed local source";
            const third = await pkg.getCompileOptionsAsync(options);
            chai.expect(third.extinfo.sha).not.equals(second.extinfo.sha);
            pxt.appTargetVariant = "other";
            pxt.reloadAppTargetVariant();
            const variant = await pkg.getCompileOptionsAsync(options);
            chai.expect(variant.extinfo.generatedFiles["/part.mk"]).equals("# old fragment");
            delete pxt.appTarget.bundledpkgs["board---first"];
            chai.expect(host.getBundledPackageId(pkg.resolveDep("board"))).equals("board---first");
            chai.expect((await pkg.getCompileOptionsAsync(options)).extinfo.sha).equals(variant.extinfo.sha);
            const missingBundleTarget = pxt.getUnpatchedAppTarget();
            const missingBundleVariant: pxt.TargetBundle = pxt.Util.clone(other);
            delete missingBundleTarget.bundledpkgs["board---first"];
            delete missingBundleVariant.bundledpkgs["board---first"];
            missingBundleTarget.variants.other = missingBundleVariant;
            pxt.setAppTarget(missingBundleTarget);
            pxt.reloadAppTargetVariant();
            await expectRejected(pkg.getCompileOptionsAsync(options), "not in the target bundle");
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("allows cloud builds of bundled libraries while rejecting unsupported local script changes", () => {
        for (const [mode, expected] of [
            ["cloud", undefined], ["edited", "Rebuild the target bundle first"],
            ["missing", "not in the generated target bundle"], ["unbundled", "not supported"], ["current", undefined]
        ]) {
            const host: pxt.Host = {
                getBundledPackageId: () => mode == "unbundled" ? undefined : "board",
                readFile: (_pkg, filename) => filename == "Makefile" ? mode == "edited" ? "# edited" : "# saved" : undefined,
                writeFile: () => {},
                getHexInfoAsync: async () => undefined,
                downloadPackageAsync: async () => {},
                cacheGetAsync: async () => undefined, cacheStoreAsync: async () => {}
            };
            const pkg = new pxt.MainPackage(host);
            pkg.config = { name: "board", dependencies: {}, files: ["Makefile", "optional.mk"], testFiles: ["test.mk"] };
            const check: (pkg: pxt.MainPackage, host: pxt.Host) => void =
                commandScript("checkNativeBuildContext").runInNewContext({
                    pxt: {
                        getAppTargetVariant: pxt.getAppTargetVariant,
                        getUnpatchedAppTarget: () => ({
                            bundledpkgs: mode == "missing" ? {} : { board: { Makefile: "# saved" } }
                        }),
                        packageUtils: pxt.packageUtils
                    },
                    U: pxt.Util, forceLocalBuild: mode != "cloud"
                });
            if (expected) chai.expect(() => check(pkg, host), mode).throws(expected);
            else check(pkg, host);
        }
    });

    it("validates conditional scripts only when their runtime dependency is present", () => {
        const host: pxt.Host = {
            getBundledPackageId: () => "board",
            readFile: () => "# edited",
            writeFile: () => {},
            getHexInfoAsync: async () => undefined,
            downloadPackageAsync: async () => {},
            cacheGetAsync: async () => undefined, cacheStoreAsync: async () => {}
        };
        const pkg = new pxt.MainPackage(host);
        pkg.config = {
            name: "board", dependencies: {}, files: ["source.cpp", "optional.mk"],
            fileDependencies: { "optional.mk": "feature" }
        };
        const check: (pkg: pxt.MainPackage, host: pxt.Host) => void =
            commandScript("checkNativeBuildContext").runInNewContext({
                pxt: {
                    getAppTargetVariant: pxt.getAppTargetVariant,
                    getUnpatchedAppTarget: () => ({ bundledpkgs: { board: { "optional.mk": "# saved" } } }),
                    packageUtils: pxt.packageUtils
                },
                U: pxt.Util
            });
        check(pkg, host);
        const feature = new pxt.Package("feature", "*", pkg, pkg, "feature");
        feature.config = { name: "feature", dependencies: {}, files: [] };
        pkg.config.dependencies.feature = "*";
        pkg.deps.feature = feature;
        chai.expect(() => check(pkg, host)).throws("Local build file board/optional.mk differs");
        feature.cppOnly = true;
        check(pkg, host);
    });

    it("validates root test scripts only when tests are enabled and never validates dependency tests", () => {
        const host: pxt.Host = {
            getBundledPackageId: () => "board",
            readFile: () => "# edited",
            writeFile: () => {},
            getHexInfoAsync: async () => undefined,
            downloadPackageAsync: async () => {},
            cacheGetAsync: async () => undefined, cacheStoreAsync: async () => {}
        };
        const pkg = new pxt.MainPackage(host);
        pkg.config = { name: "board", dependencies: {}, files: ["source.cpp"], testFiles: ["test.mk"] };
        const check: (pkg: pxt.MainPackage, host: pxt.Host) => void =
            commandScript("checkNativeBuildContext").runInNewContext({
                pxt: {
                    getAppTargetVariant: pxt.getAppTargetVariant,
                    getUnpatchedAppTarget: () => ({ bundledpkgs: { board: { "test.mk": "# saved" } } }),
                    packageUtils: pxt.packageUtils
                },
                U: pxt.Util
            });
        pkg.ignoreTests = true;
        check(pkg, host);
        pkg.ignoreTests = false;
        chai.expect(() => check(pkg, host)).throws("Local build file board/test.mk differs");
        const project = new pxt.MainPackage(host);
        project.config = { name: "project", dependencies: { board: "*" }, files: [] };
        const dependency = new pxt.Package("board", "*", project, project, "board");
        dependency.config = pkg.config;
        project.deps.board = dependency;
        check(project, host);
    });

    it("selects scripts for the requested native variant without changing the active target", () => {
        const host: pxt.Host = {
            getBundledPackageId: () => "board",
            readFile: () => "# edited",
            writeFile: () => {},
            getHexInfoAsync: async () => undefined,
            downloadPackageAsync: async () => {},
            cacheGetAsync: async () => undefined, cacheStoreAsync: async () => {}
        };
        const pkg = new pxt.MainPackage(host);
        pkg.config = {
            name: "board", dependencies: {}, files: ["source.cpp", "variant.mk"],
            fileDependencies: { "variant.mk": "target:other" }
        };
        const target = {
            id: "base", bundledpkgs: { board: { "variant.mk": "# saved" } },
            variants: { base: { id: "base" }, other: { id: "other" } }
        };
        const activeTarget = pxt.appTarget;
        const snapshot = JSON.stringify(target);
        const context = {
            getAppTargetVariant: pxt.getAppTargetVariant,
            getUnpatchedAppTarget: () => target,
            appTargetVariant: "other",
            packageUtils: pxt.packageUtils
        };
        const check: (pkg: pxt.MainPackage, host: pxt.Host, variant?: string) => void =
            commandScript("checkNativeBuildContext").runInNewContext({ pxt: context, U: pxt.Util });
        check(pkg, host, "base");
        chai.expect(() => check(pkg, host, "other")).throws("Local build file board/variant.mk differs");
        chai.expect(() => check(pkg, host)).throws("Local build file board/variant.mk differs");
        context.appTargetVariant = "base";
        check(pkg, host);
        chai.expect(() => check(pkg, host, "other")).throws("Local build file board/variant.mk differs");
        chai.expect(JSON.stringify(target)).equals(snapshot);
        chai.expect(pxt.appTarget).equals(activeTarget);
    });

    it("skips native build-context checks for source-only libraries absent from the target bundle", () => {
        const host: pxt.Host = {
            getBundledPackageId: () => { throw new Error("Unexpected bundle lookup for a source-only library"); },
            readFile: () => undefined,
            writeFile: () => {},
            getHexInfoAsync: async () => undefined,
            downloadPackageAsync: async () => {},
            cacheGetAsync: async () => undefined,
            cacheStoreAsync: async () => {}
        };
        const pkg = new pxt.MainPackage(host);
        pkg.config = { name: "new-board", files: ["source.cpp"], dependencies: {} };
        const check: (pkg: pxt.MainPackage, host: pxt.Host) => void =
            commandScript("checkNativeBuildContext").runInNewContext({
                pxt: {
                    getAppTargetVariant: pxt.getAppTargetVariant,
                    getUnpatchedAppTarget: () => ({ bundledpkgs: {} }),
                    packageUtils: pxt.packageUtils
                },
                U: pxt.Util
            });
        check(pkg, host);
    });

    it("checks CLI support before cache hits and never uses offline cloud output for forced local builds", async () => {
        for (const mode of ["cloud", "local", "cached", "unsupported"]) {
            let cloudCalls = 0;
            let localCalls = 0;
            let cacheReads = 0;
            let owner: pxt.MainPackage;
            const hex = { hex: [":test"] };
            const Host: new () => pxt.Host & {
                queue: { enqueue(): Promise<pxtc.HexInfo> };
            } = commandScript("Host").runInNewContext({
                pxt: {
                    Util: pxt.Util, options: {}, debug: () => {},
                    hexloader: { getHexInfoAsync: async () => { cloudCalls++; return hex; } }
                },
                process: { env: {} }, path, nodeutil: { targetDir: "." }, mainPkg: undefined,
                checkNativeBuildContext: (pkg: pxt.MainPackage, _host: pxt.Host, variant?: string) => {
                    chai.expect(pkg).equals(owner);
                    chai.expect(variant).equals("other");
                    if (mode == "unsupported") throw new Error("Rebuild the target bundle first");
                },
                forceBuild: false, forceLocalBuild: mode == "local", forceCloudBuild: true, useCompileServiceDocker: false,
                fs: { readFileSync: () => {
                    cacheReads++;
                    if (mode == "cached" || mode == "local") return ":test";
                    throw new Error("Not cached");
                } }
            });
            const host = new Host();
            owner = new pxt.MainPackage(host);
            host.queue = { enqueue: async () => { localCalls++; return hex; } };
            const info: pxtc.ExtensionInfo = {
                functions: [], generatedFiles: {}, extensionFiles: {}, sha: "test", compileData: "",
                shimsDTS: "", enumsDTS: "", onlyPublic: false, appVariant: "other"
            };
            if (mode == "unsupported") {
                await expectRejected(Promise.resolve().then(() => host.getHexInfoAsync(info, owner)), "Rebuild the target bundle first");
            } else await host.getHexInfoAsync(info, owner);
            chai.expect(cloudCalls, mode).equals(mode == "cloud" ? 1 : 0);
            chai.expect(localCalls, mode).equals(mode == "local" ? 1 : 0);
            chai.expect(cacheReads, mode).equals(mode == "local" || mode == "unsupported" ? 0 : 1);
        }
    });
});

describe("bump Git pushes", function () {
    this.timeout(20000);
    let originalDirectory: string;
    let temporaryDirectory: string;
    let remote: string;
    let working: string;
    let initialCommit: string;

    const git = (cwd: string, ...args: string[]): string =>
        child_process.execFileSync("git", cwd === remote ? ["--git-dir", remote, ...args] : args,
            { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const rejectRef = (ref: string) => {
        const hook = path.join(remote, "hooks", "update");
        fs.writeFileSync(hook, `#!/bin/sh\nif [ "$1" = "${ref}" ]; then\n    exit 1\nfi\nexit 0\n`);
        fs.chmodSync(hook, 0o755);
    };

    beforeEach(() => {
        originalDirectory = process.cwd();
        temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pxt-bump-"));
        remote = path.join(temporaryDirectory, "remote");
        working = path.join(temporaryDirectory, "working");
        git(temporaryDirectory, "init", "--bare", "--initial-branch=main", remote);
        git(temporaryDirectory, "init", "--initial-branch=main", working);
        git(remote, "config", "core.hooksPath", path.join(remote, "hooks"));
        git(working, "config", "core.hooksPath", path.join(working, ".git", "hooks"));
        git(working, "config", "user.name", "PXT tests");
        git(working, "config", "user.email", "pxt-tests@example.com");
        git(working, "config", "commit.gpgsign", "false");
        git(working, "config", "tag.gpgsign", "false");
        git(working, "config", "push.followTags", "true");
        git(working, "commit", "--allow-empty", "-m", "initial");
        git(working, "remote", "add", "origin", remote);
        git(working, "push", "--no-follow-tags", "--set-upstream", "origin", "HEAD");
        initialCommit = git(working, "rev-parse", "HEAD");
        git(working, "commit", "--allow-empty", "-m", "bump version");
        git(working, "tag", "-a", "v1.0.1", "-m", "v1.0.1");
        process.chdir(working);
    });

    afterEach(() => {
        process.chdir(originalDirectory);
        if (temporaryDirectory) rimraf.sync(temporaryDirectory);
    });

    it("reproduces a tag-only publication with a non-atomic push", async () => {
        rejectRef("refs/heads/main");
        await expectRejected(nodeutil.runGitAsync("push", "--follow-tags", "origin", "HEAD"), "Exit code:");
        chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(initialCommit);
        chai.expect(git(remote, "rev-parse", "v1.0.1^{}")).equals(git(working, "rev-parse", "HEAD"));
    });

    it("does not publish the tag if the server rejects the bump commit", async () => {
        rejectRef("refs/heads/main");
        await expectRejected(nodeutil.gitPushAsync(), "Exit code:");
        chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(initialCommit);
        chai.expect(git(remote, "tag", "--list")).equals("");
    });

    it("does not publish the commit if the server rejects its tag", async () => {
        rejectRef("refs/tags/v1.0.1");
        await expectRejected(nodeutil.gitPushAsync(), "Exit code:");
        chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(initialCommit);
        chai.expect(git(remote, "tag", "--list")).equals("");
    });

    it("publishes the accepted bump commit and tag together", async () => {
        await nodeutil.gitPushAsync();
        const commit = git(working, "rev-parse", "HEAD");
        chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(commit);
        chai.expect(git(remote, "rev-parse", "v1.0.1^{}")).equals(commit);
    });

    it("does not fall back when the server does not support atomic pushes", async () => {
        git(remote, "config", "receive.advertiseAtomic", "false");
        await expectRejected(nodeutil.gitPushAsync(), "Exit code:");
        chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(initialCommit);
        chai.expect(git(remote, "tag", "--list")).equals("");
    });

    it("does not publish tags on a PR push even with push.followTags enabled", async () => {
        await nodeutil.gitPushAsync(false);
        chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(git(working, "rev-parse", "HEAD"));
        chai.expect(git(remote, "tag", "--list")).equals("");
    });

    it("does not publish tags when creating a PR branch", async () => {
        await nodeutil.createBranchAsync("pxt-bump-test");
        chai.expect(git(remote, "rev-parse", "refs/heads/pxt-bump-test")).equals(git(working, "rev-parse", "HEAD"));
        chai.expect(git(remote, "tag", "--list")).equals("");
    });

    for (const kind of ["target", "extension"] as const) {
        it(`honors a configured push remote and refspec for a direct ${kind} bump`, async () => {
            const destination = path.join(temporaryDirectory, "publishing");
            git(temporaryDirectory, "init", "--bare", "--initial-branch=release", destination);
            git(working, "remote", "add", "publishing", destination);
            git(working, "config", "branch.main.pushRemote", "publishing");
            git(working, "config", "remote.publishing.push", "HEAD:refs/heads/release");
            const command = bumpCommand({ kind, protection: false, pushGit: nodeutil.runGitAsync });
            await command.run();
            const commit = git(working, "rev-parse", "HEAD");
            chai.expect(git(temporaryDirectory, "--git-dir", destination, "rev-parse", "refs/heads/release")).equals(commit);
            chai.expect(git(temporaryDirectory, "--git-dir", destination, "rev-parse", "v1.0.1^{}")).equals(commit);
            chai.expect(git(remote, "rev-parse", "refs/heads/main")).equals(initialCommit);
            chai.expect(git(remote, "tag", "--list")).equals("");
        });
    }
});
