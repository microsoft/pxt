/// <reference path="../../built/pxtlib.d.ts"/>

/* eslint-disable import/no-unassigned-import */
import "mocha";
import * as chai from "chai";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { createExtensionInput } from "./extensioninput";

import * as localrepos from "../../cli/localrepos";

// the cli modules read pxtlib from the global scope, as they do in pxt.js
(global as any).pxt = pxt;

import * as nodeutil from "../../cli/nodeutil";
import "./bump";
import "./buildengine";

function extensionTestTarget(): pxt.TargetBundle {
    return {
        id: "extension-test",
        name: "Extension test",
        corepkg: "core",
        compile: { isNative: false, hasHex: false, switches: {} },
        compileService: { serviceId: "native", gittag: "v1", buildEngine: "dockermake" },
        appTheme: {},
        blocksprj: undefined,
        tsprj: undefined,
        bundledpkgs: {},
        bundleddirs: [],
        versions: { target: "1.0.0" }
    };
}

function extensionTestFiles(): pxt.Map<string> {
    return {
        "pxt.json": JSON.stringify({
            name: "project",
            dependencies: {},
            files: ["main.cpp", "shims.d.ts", "enums.d.ts"]
        }),
        "main.cpp": `
namespace test {
    /**
     * Test function.
     */
    //% block="test %value"
    int run(int value = 1) {
        return value;
    }
}
`
    };
}

type ExtensionInfoRequest = pxt.cpp.CompileExtProjectReq;

function createExtensionRequest(
    files: pxt.Map<string>,
    target: pxt.TargetBundle,
    variant: string,
    rootBundleId?: string
): ExtensionInfoRequest {
    return JSON.parse(pxt.cpp.createExtensionInfoRequest(createExtensionInput(files, target, rootBundleId, variant), target, variant)) as ExtensionInfoRequest;
}

describe("backend extension info", () => {
    it("generates and caches variant extension info without the Package class or browser globals", () => {
        const backendGlobal: { pxt?: typeof pxt } = {};
        vm.runInNewContext(fs.readFileSync("built/backendutils.js", "utf8"), {
            global: backendGlobal,
            TextEncoder,
            btoa: (value: string) => Buffer.from(value, "binary").toString("base64")
        });
        const backend = backendGlobal.pxt;
        chai.assert.isDefined(backend);
        chai.expect(backend.Package).equals(undefined);
        for (const key of ["appTarget", "appTargetVariant", "debug", "perf"]) {
            Object.defineProperty(backend, key, {
                get: () => { throw new Error(`Unexpected backend global access: pxt.${key}`); }
            });
        }
        const messages: string[] = [];
        const measurements: string[] = [];
        const host: pxt.cpp.ExtensionInfoHost = {
            cache: {},
            logger: {
                debug: message => messages.push(message),
                log: message => messages.push(message)
            },
            perf: {
                measureStart: name => measurements.push("start:" + name),
                measureEnd: name => measurements.push("end:" + name)
            }
        };
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.codal = { libraries: ["github:owner/native#v1"] };
        files["pxt.json"] = JSON.stringify(config);
        const target = extensionTestTarget();
        const variant = extensionTestTarget();
        variant.compileService = {
            serviceId: "codal", gittag: "v1", buildEngine: "codal",
            codalTarget: "board", githubCorePackage: "owner/core"
        };
        variant.id = "variant-target";
        variant.versions.target = "2.0.0";
        variant.compile.switches.profile = true;
        target.variants = { codal: variant };
        const result = backend.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "codal"), target, "codal", host);
        chai.expect(result.shimsDTS).contains("function run(value?: int32): int32;");
        chai.expect(result.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_PROFILE 1");
        chai.expect(result.generatedFiles["/codal.json"]).contains("https://github.com/owner/native");
        const compileData = Buffer.from(result.compileData, "base64");
        chai.expect(result.sha).equals(crypto.createHash("sha256").update(compileData).digest("hex"));
        chai.expect(backend.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "codal"), target, "codal", host)).deep.equals(result);
        chai.expect(messages[messages.length - 1]).equals("Using cached extinfo");
        chai.expect(measurements).deep.equals(["start:sha256buffer", "end:sha256buffer"]);
        const request = JSON.parse(backend.cpp.createExtensionInfoRequest(createExtensionInput(files, target, undefined, "codal"), target, "codal")) as ExtensionInfoRequest;
        chai.expect(request.target).equals(target.id);
        chai.expect(request.versions.target).equals(target.versions.target);
        chai.expect(request.compileSwitches).deep.equals(variant.compile.switches);
        variant.compile.switches.profile = false;
        const prepared = backend.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        chai.expect(prepared.shimsDTS).equals(result.shimsDTS);
        chai.expect(prepared.generatedFiles["/pxtapp/pxtconfig.h"]).equals(result.generatedFiles["/pxtapp/pxtconfig.h"]);
        config.files.push("Makefile");
        files["pxt.json"] = JSON.stringify(config);
        files["Makefile"] = "# request copy";
        target.bundledpkgs["project---library"] = { "Makefile": "# bundled makefile" };
        const libraryRequest = JSON.parse(backend.cpp.createExtensionInfoRequest(
            createExtensionInput(files, target, "project---library", "codal"), target, "codal"
        )) as ExtensionInfoRequest;
        const library = backend.cpp.getExtensionInfo(
            libraryRequest, target, libraryRequest.variant, host,
            libraryRequest.compileSwitches
        );
        chai.expect(libraryRequest.packages[libraryRequest.rootId].bundleId).equals("project---library");
        chai.expect(libraryRequest.packages[libraryRequest.rootId].files["Makefile"]).equals(undefined);
        chai.expect(library.extensionFiles["/pxtapp/project/main.cpp"]).equals(files["main.cpp"]);
        chai.expect(library.generatedFiles["/Makefile"]).equals("# bundled makefile");
        chai.expect(backend.docs.normalizeStaticMarkdown("text")).equals("text");
    });
});

describe("shared package configuration helpers", () => {
    it("keeps file conditions, test files and warning behavior consistent with Package.getFiles", () => {
        const target = extensionTestTarget();
        target.id = "board";
        target.platformid = "platform";
        const config: pxt.PackageConfig = {
            name: "project",
            dependencies: { feature: "*", native: "*" },
            files: ["enabled.cpp", "native.cpp", "platform.cpp", "target.cpp", "invalid.cpp", "short-circuit.cpp"],
            testFiles: ["test.cpp"],
            fileDependencies: {
                "enabled.cpp": "missing && feature || !!feature && !native",
                "native.cpp": "native",
                "platform.cpp": " target:platform ",
                "target.cpp": "target:board",
                "invalid.cpp": " unknown:condition ",
                "short-circuit.cpp": "feature || invalid:syntax"
            }
        };
        const snapshot = JSON.stringify(config);
        const invalid: string[] = [];
        const expected = ["enabled.cpp", "platform.cpp", "target.cpp", "short-circuit.cpp", "test.cpp"];
        chai.expect(pxt.packageUtils.getConfigFiles(
            config, true, target, id => id == "feature",
            (condition, filename) => invalid.push(`${condition} in ${filename}`)
        )).deep.equals(expected);
        chai.expect(invalid).deep.equals(["unknown:condition in invalid.cpp"]);
        chai.expect(JSON.stringify(config)).equals(snapshot);

        const previousTarget = pxt.appTarget;
        const previousLog = pxt.log;
        const previousWarnings = pxt.Package.depWarnings;
        const warnings: string[] = [];
        try {
            pxt.appTarget = target;
            pxt.log = message => warnings.push(message);
            pxt.Package.depWarnings = {};
            const main = new pxt.MainPackage(undefined);
            main.config = config;
            main.deps["feature"] = new pxt.Package("feature", "*", main, main, "feature");
            const native = main.deps["native"] = new pxt.Package("native", "*", main, main, "native");
            native.cppOnly = true;
            chai.expect(main.getFiles()).deep.equals(expected);
            main.ignoreTests = true;
            chai.expect(main.getFiles()).deep.equals(expected.slice(0, -1));
            chai.expect(warnings).deep.equals(["invalid dependency expression: unknown:condition in this/invalid.cpp"]);
        } finally {
            pxt.appTarget = previousTarget;
            pxt.log = previousLog;
            pxt.Package.depWarnings = previousWarnings;
        }
    });

    it("shares dependency merging without changing test availability, precedence or input configs", () => {
        const config: pxt.PackageConfig = {
            name: "project",
            files: [],
            dependencies: { regular: "pub:regular", override: "pub:base" },
            testDependencies: {
                override: "pub:test", test: "*", unavailable: "*", external: "github:owner/test"
            },
            cppDependencies: { override: "embed:cpp", native: "embed:native" }
        };
        const snapshot = JSON.stringify(config);
        const expected = {
            regular: "pub:regular", override: "embed:cpp",
            test: "*", external: "github:owner/test", native: "embed:native"
        };
        const dependencies = pxt.packageUtils.getConfigDependencies(
            config, true, true, (id, version) => version != "*" || id == "test"
        );
        chai.expect(dependencies).deep.equals(expected);
        dependencies["regular"] = "changed";
        chai.expect(JSON.stringify(config)).equals(snapshot);
        chai.expect(pxt.packageUtils.getConfigDependencies(
            config, false, false, () => { throw new Error("Unexpected test dependency lookup"); }
        )).deep.equals(config.dependencies);

        const previousTarget = pxt.appTarget;
        try {
            const target = extensionTestTarget();
            target.bundledpkgs["test"] = {};
            pxt.appTarget = target;
            const main = new pxt.MainPackage(undefined);
            main.config = config;
            chai.expect(main.dependencies(true)).deep.equals(expected);
            const dependency = new pxt.Package("dependency", "*", main, main, "dependency");
            dependency.config = config;
            chai.expect(dependency.dependencies(true)).deep.equals({
                regular: "pub:regular", override: "embed:cpp", native: "embed:native"
            });
        } finally {
            pxt.appTarget = previousTarget;
        }
    });
});

describe("extension info explicit inputs", () => {
    const descriptors: pxt.Map<PropertyDescriptor> = {};
    let host: pxt.cpp.ExtensionInfoHost;
    let messages: string[];
    let measurements: string[];

    beforeEach(() => {
        messages = [];
        measurements = [];
        host = {
            cache: {},
            logger: {
                debug: message => messages.push(message),
                log: message => messages.push(message)
            },
            perf: {
                measureStart: name => measurements.push("start:" + name),
                measureEnd: name => measurements.push("end:" + name)
            }
        };
        for (const key of ["appTarget", "appTargetVariant", "debug", "perf"]) {
            descriptors[key] = Object.getOwnPropertyDescriptor(pxt, key);
            Object.defineProperty(pxt, key, {
                configurable: true,
                get: () => { throw new Error(`Unexpected global access: pxt.${key}`); }
            });
        }
    });

    afterEach(() => {
        for (const key of Object.keys(descriptors)) {
            if (descriptors[key]) Object.defineProperty(pxt, key, descriptors[key]);
            else Reflect.deleteProperty(pxt, key);
        }
    });

    it("generates shims using only the supplied files, unmodified target and host", () => {
        const target = extensionTestTarget();
        const files = extensionTestFiles();
        Object.freeze(target.compile.switches);
        Object.freeze(target.compile);
        Object.freeze(target.compileService);
        Object.freeze(target);
        Object.freeze(files);
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(result.shimsDTS).contains("function run(value?: int32): int32;");
        chai.expect(result.functions.map(f => f.name)).deep.equals(["test::run"]);
        chai.expect(result.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_UTF8 1");
        chai.expect(result.generatedFiles["/pxtapp/pointers.cpp"]).contains("PXT_FNPTR(::test::run)");
        chai.expect(result.sha).matches(/^[a-f0-9]{64}$/);
        chai.expect(JSON.parse(Buffer.from(result.compileData, "base64").toString()).config).equals("native");
        chai.expect(target.compile.utf8).equals(undefined);
    });

    it("preserves conditional branches, enum values and argument defaults when parsing C++", () => {
        const files = extensionTestFiles();
        files["main.cpp"] = `
namespace test {
#if 0
//% block
int excluded();
#elif
//% block
int included();
#endif
#if false
//% block
int alsoExcluded();
#else
//% block
int fallback();
#endif
#if PXT_UTF8
//% block
int utf8Only();
#endif
enum Values {
    First,
    Second = -2,
    Third = true,
    Fourth =   ,
    Fifth,
}
/**
 * Parse defaults.
 */
//% block
int run(int value = -7, int other = NULL, String text);
}
`.replace(/\n/g, "\r\n");
        const target = extensionTestTarget();
        target.compile.utf8 = false;
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(result.functions.map(f => f.name)).deep.equals(["test::included", "test::fallback", "test::run"]);
        chai.expect(result.enumsDTS).contains("Second = -2,");
        chai.expect(result.enumsDTS).contains("Third = 1,");
        chai.expect(result.enumsDTS).contains("Fourth = 2,");
        chai.expect(result.enumsDTS).contains("Fifth = 3,");
        chai.expect(result.shimsDTS).contains("function run(value?: int32, other?: int32, text: string): int32;");
        chai.expect(result.shimsDTS).contains("value.defl=-7");
        chai.expect(result.shimsDTS).contains("other.defl=0");
        target.compile.utf8 = true;
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host).functions.map(f => f.name))
            .deep.equals(["test::included", "test::fallback", "test::utf8Only", "test::run"]);
    });

    it("parses unterminated C++ conditionals without rescanning the source", () => {
        for (const prefix of [
            "#if X" + "\n".repeat(20000),
            "#if X\nx\n".repeat(20000),
            "#if X\nx\n" + "\n".repeat(20000)
        ]) {
            const files = extensionTestFiles();
            files["main.cpp"] = prefix + files["main.cpp"];
            const result: pxtc.ExtensionInfo = vm.runInNewContext(
                "generate(input, target, undefined, host)",
                {
                    generate: pxt.cpp.getExtensionInfo, input: createExtensionInput(files, extensionTestTarget()),
                    target: extensionTestTarget(), host
                },
                { timeout: 1000 }
            );
            chai.expect(result.functions.map(f => f.name)).deep.equals(["test::run"]);
        }
    });

    it("parses long C++ return types and arguments without quadratic suffix searches", () => {
        const files = extensionTestFiles();
        const type = "_".repeat(100000) + "Value";
        const arg = "a".repeat(100000);
        files["main.cpp"] = `namespace test {
/**
 * Long identifiers.
 */
//% block
${type}** run(int ${arg});
}`;
        const result: pxtc.ExtensionInfo = vm.runInNewContext(
            "generate(input, target, undefined, host)",
            {
                generate: pxt.cpp.getExtensionInfo, input: createExtensionInput(files, extensionTestTarget()),
                target: extensionTestTarget(), host
            },
            { timeout: 1000 }
        );
        chai.expect(result.functions[0].argsFmt).deep.equals(["_" + type, "I"]);
        chai.expect(result.shimsDTS).contains(`run(${arg}: int32)`);
    });

    it("reports malformed long C++ arguments without quadratic backtracking", () => {
        const files = extensionTestFiles();
        files["main.cpp"] = `namespace test {
//% block
int run(int ${"a".repeat(100000)}! = 1);
}`;
        chai.expect(() => vm.runInNewContext(
            "generate(input, target, undefined, host)",
            {
                generate: pxt.cpp.getExtensionInfo, input: createExtensionInput(files, extensionTestTarget()),
                target: extensionTestTarget(), host
            },
            { timeout: 1000 }
        )).throws("invalid argument:");
    });

    it("passes through malformed long enum members without quadratic backtracking", () => {
        const files = extensionTestFiles();
        const member = "Value" + " ".repeat(100000) + "!";
        files["main.cpp"] = `namespace test {
enum Values {
${member}
}
}`;
        const result: pxtc.ExtensionInfo = vm.runInNewContext(
            "generate(input, target, undefined, host)",
            {
                generate: pxt.cpp.getExtensionInfo, input: createExtensionInput(files, extensionTestTarget()),
                target: extensionTestTarget(), host
            },
            { timeout: 1000 }
        );
        chai.expect(result.enumsDTS).contains(member);
    });

    it("resolves different build engines and compile switches without leaking between variants", () => {
        const target = extensionTestTarget();
        const variant = extensionTestTarget();
        variant.compile = { isNative: false, hasHex: false, nativeType: "vm", switches: { profile: true } };
        variant.compileService = {
            serviceId: "platformio", gittag: "v2", buildEngine: "platformio", platformioIni: ["[env:test]"]
        };
        target.variants = { vm: variant };
        const snapshot = JSON.stringify(target);
        const files = extensionTestFiles();
        const vm = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "vm"), target, "vm", host);
        const native = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(vm.generatedFiles["/src/pxtconfig.h"]).contains("#define PXT_VM 1");
        chai.expect(vm.generatedFiles["/src/pxtconfig.h"]).contains("#define PXT_PROFILE 1");
        chai.expect(vm.generatedFiles["/src/pointers.cpp"]).contains("_wrp_test__run");
        chai.expect(vm.generatedFiles["/platformio.ini"]).contains("[env:test]");
        chai.expect(vm.platformio.dependencies).deep.equals({});
        chai.expect(native.npmDependencies).deep.equals({});
        chai.expect(native.generatedFiles["/pxtapp/pxtconfig.h"]).not.contains("PXT_VM");
        chai.expect(JSON.stringify(target)).equals(snapshot);
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "vm"), target, "vm", host)).deep.equals(vm);
    });

    it("reuses the host cache and emits logger and performance hooks only as needed", () => {
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.files.push("main.ts");
        files["pxt.json"] = JSON.stringify(config);
        files["main.ts"] = "// first";
        const target = extensionTestTarget();
        const first = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(messages[0]).equals("Generating new extinfo");
        chai.expect(messages.some(message => message.indexOf("pxtconfig.h:") == 0)).equals(true);
        chai.expect(measurements).deep.equals(["start:sha256buffer", "end:sha256buffer"]);
        files["main.ts"] = "// second";
        const second = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(second).deep.equals(first);
        chai.expect(second).not.equals(first);
        chai.expect(messages[messages.length - 1]).equals("Using cached extinfo");
        chai.expect(measurements.length).equals(2);
        pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, { ...host, cache: {} });
        chai.expect(messages.filter(message => message == "Generating new extinfo").length).equals(2);
        chai.expect(measurements.length).equals(4);
    });

    it("honors file conditions, test files, C++ dependencies and disabled variants", () => {
        const target = extensionTestTarget();
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: ["main.cpp", "excluded.cpp"], testFiles: ["test.cpp"],
                dependencies: { feature: "pub:feature" }, cppDependencies: { native: "embed:native" },
                fileDependencies: { "excluded.cpp": "!feature", "main.cpp": "feature && !native || target:other" }
            }),
            "main.cpp": "// enabled",
            "test.cpp": "// tests",
            "pxt_modules/feature/pxt.json": JSON.stringify({
                name: "feature", files: ["feature.cpp"], dependencies: {}, disablesVariants: ["disabled"], utf8: true
            }),
            "pxt_modules/feature/feature.cpp": "// feature",
            "pxt_modules/native/pxt.json": JSON.stringify({
                name: "native", files: ["native.cpp"], dependencies: {}
            }),
            "pxt_modules/native/native.cpp": "// native"
        };
        target.compile.utf8 = false;
        target.variants = { disabled: extensionTestTarget() };
        const enabled = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(enabled.extensionFiles["/pxtapp/this/main.cpp"]).equals("// enabled");
        chai.expect(enabled.extensionFiles["/pxtapp/this/test.cpp"]).equals("// tests");
        chai.expect(enabled.extensionFiles["/pxtapp/this/excluded.cpp"]).equals(undefined);
        chai.expect(enabled.extensionFiles["/pxtapp/native/native.cpp"]).equals("// native");
        chai.expect(enabled.generatedFiles["/pxtapp/pxtconfig.h"]).contains("PXT_UTF8");
        const disabled = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "disabled"), target, "disabled", host);
        chai.expect(disabled.disabledDeps).equals("feature, this");
        chai.expect(disabled.extensionFiles["/pxtapp/feature/feature.cpp"]).equals(undefined);
        chai.expect(disabled.shimsDTS).equals("");
        chai.expect(disabled.onlyPublic).equals(true);
    });

    it("includes native test dependencies only when their files are supplied", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: [], dependencies: {},
                testDependencies: { test: "*", unavailable: "*" }
            }),
            "pxt_modules/test/pxt.json": JSON.stringify({
                name: "test", files: ["test.cpp"], dependencies: {}
            }),
            "pxt_modules/test/test.cpp": "// test dependency"
        };
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, extensionTestTarget()), extensionTestTarget(), undefined, host)
            .extensionFiles["/pxtapp/test/test.cpp"]).equals("// test dependency");
    });

    it("resolves runtime, test and C++ dependencies by configuration name independently of their directory", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: ["main.cpp"], dependencies: { hw: "*" },
                testDependencies: { test: "*" }, cppDependencies: { native: "*" },
                fileDependencies: { "main.cpp": "hw && test && !native" }
            }),
            "main.cpp": "// project",
            "pxt_modules/hw---stm32f401/pxt.json": JSON.stringify({
                name: "hw", files: ["hw.cpp"], dependencies: {}
            }),
            "pxt_modules/hw---stm32f401/hw.cpp": "// hardware",
            "pxt_modules/test-extension/pxt.json": JSON.stringify({
                name: "test", files: ["test.cpp"], dependencies: {}
            }),
            "pxt_modules/test-extension/test.cpp": "// test",
            "pxt_modules/native-extension/pxt.json": JSON.stringify({
                name: "native", files: ["native.cpp"], dependencies: {}
            }),
            "pxt_modules/native-extension/native.cpp": "// native"
        };
        const target = extensionTestTarget();
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(result.extensionFiles["/pxtapp/hw/hw.cpp"]).equals("// hardware");
        chai.expect(result.extensionFiles["/pxtapp/test/test.cpp"]).equals("// test");
        chai.expect(result.extensionFiles["/pxtapp/native/native.cpp"]).equals("// native");
        chai.expect(result.extensionFiles["/pxtapp/this/main.cpp"]).equals("// project");
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host)).deep.equals(result);
        files["pxt_modules/hw---stm32f401/hw.cpp"] = "// changed hardware";
        const changed = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(changed.extensionFiles["/pxtapp/hw/hw.cpp"]).equals("// changed hardware");
        chai.expect(changed.sha).not.equals(result.sha);
    });

    it("resolves variant package prefixes even when the configuration name includes the variant", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({ name: "project", files: [], dependencies: { hw: "*" } }),
            "pxt_modules/hw---stm32f401/pxt.json": JSON.stringify({
                name: "hw---stm32f401", files: ["hw.cpp"], dependencies: {}
            }),
            "pxt_modules/hw---stm32f401/hw.cpp": "// hardware"
        };
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, extensionTestTarget()), extensionTestTarget(), undefined, host)
            .extensionFiles["/pxtapp/hw---stm32f401/hw.cpp"]).equals("// hardware");
    });

    it("uses resolved references independently of shared package display names", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({ name: "project", files: [], dependencies: {} }),
            "pxt_modules/first/pxt.json": JSON.stringify({ name: "hw", files: ["hw.cpp"], dependencies: {} }),
            "pxt_modules/first/hw.cpp": "// first",
            "pxt_modules/second/pxt.json": JSON.stringify({ name: "hw", files: ["hw.cpp"], dependencies: {} }),
            "pxt_modules/second/hw.cpp": "// second"
        };
        const target = extensionTestTarget();
        const input = createExtensionInput(files, target);
        input.packages.this.dependencies.hw = "second";
        chai.expect(pxt.cpp.getExtensionInfo(input, target, undefined, host)
            .extensionFiles["/pxtapp/hw/hw.cpp"]).equals("// second");
        input.packages.this.dependencies.hw = "first";
        chai.expect(pxt.cpp.getExtensionInfo(input, target, undefined, host)
            .extensionFiles["/pxtapp/hw/hw.cpp"]).equals("// first");
    });

    it("does not infer dependency identities from variant prefixes", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({ name: "project", files: [], dependencies: {} }),
            "pxt_modules/hw---first/pxt.json": JSON.stringify({
                name: "hw---first", files: ["hw.cpp"], dependencies: {}
            }),
            "pxt_modules/hw---first/hw.cpp": "// first",
            "pxt_modules/hw---second/pxt.json": JSON.stringify({
                name: "hw---second", files: ["hw.cpp"], dependencies: {}
            }),
            "pxt_modules/hw---second/hw.cpp": "// second"
        };
        const target = extensionTestTarget();
        const input = createExtensionInput(files, target);
        input.packages.this.dependencies.hw = "hw---second";
        const result = pxt.cpp.getExtensionInfo(input, target, undefined, host);
        chai.expect(result.extensionFiles["/pxtapp/hw---second/hw.cpp"]).equals("// second");
        chai.expect(result.extensionFiles["/pxtapp/hw---first/hw.cpp"]).equals(undefined);
    });

    it("generates identical compile requests for aliases and canonical package identifiers", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: [], dependencies: { core: "*", consumer: "*" }
            }),
            "pxt_modules/core---board/pxt.json": JSON.stringify({
                name: "core---board", files: ["core.h", "core.cpp"], dependencies: {}
            }),
            "pxt_modules/core---board/core.h": "// core header",
            "pxt_modules/core---board/core.cpp": extensionTestFiles()["main.cpp"],
            "pxt_modules/consumer/pxt.json": JSON.stringify({
                name: "consumer", files: [], dependencies: { "core---board": "*" }
            })
        };
        const target = extensionTestTarget();
        const aliased = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(aliased.functions.map(fn => fn.name)).deep.equals(["test::run"]);
        chai.expect(aliased.generatedFiles["/pxtapp/pointers.cpp"].match(/#include "core.h"/g)).length(1);
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.dependencies = { "core---board": "*", consumer: "*" };
        files["pxt.json"] = JSON.stringify(config);
        const canonical = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(aliased.compileData).equals(canonical.compileData);
        chai.expect(aliased.sha).equals(canonical.sha);
    });

    it("tracks runtime membership and disabled variants across package aliases", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: ["main.cpp"], dependencies: { consumer: "*", hw: "*" },
                fileDependencies: { "main.cpp": "hw && hw---board" }
            }),
            "main.cpp": "// project",
            "pxt_modules/consumer/pxt.json": JSON.stringify({
                name: "consumer", files: [], dependencies: {}, cppDependencies: { "hw---board": "*" }
            }),
            "pxt_modules/hw---board/pxt.json": JSON.stringify({
                name: "hw---board", files: ["hw.cpp"], dependencies: {},
                fileDependencies: { "hw.cpp": "hw && hw---board" }, disablesVariants: ["disabled"]
            }),
            "pxt_modules/hw---board/hw.cpp": extensionTestFiles()["main.cpp"]
        };
        const target = extensionTestTarget();
        target.variants = { disabled: extensionTestTarget() };
        const enabled = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(enabled.functions.map(fn => fn.name)).deep.equals(["test::run"]);
        chai.expect(enabled.extensionFiles["/pxtapp/this/main.cpp"]).equals("// project");
        const disabled = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "disabled"), target, "disabled", host);
        chai.expect(disabled.disabledDeps).equals("hw---board, this");
        chai.expect(disabled.functions).deep.equals([]);
    });

    it("recognizes C++ aliases of runtime packages without promoting C++-only packages", () => {
        const target = extensionTestTarget();
        const input = createExtensionInput(extensionTestFiles(), target);
        input.packages.this.dependencies.runtime = "resolved:runtime";
        input.packages.this.cppDependencies = { condition: "resolved:runtime", native: "resolved:cpp" };
        input.packages.this.config.fileDependencies = { "main.cpp": "condition && !native" };
        for (const id of ["runtime", "cpp"]) {
            input.packages["resolved:" + id] = {
                config: { name: id, files: [], dependencies: {} }, files: {},
                source: { version: "pub:" + id }, nativeName: id, dependencies: {}, cppDependencies: {}
            };
        }
        const result = pxt.cpp.getExtensionInfo(input, target, undefined, host);
        chai.expect(result.extensionFiles["/pxtapp/this/main.cpp"]).equals(input.packages.this.files["main.cpp"]);
        const request = JSON.parse(pxt.cpp.createExtensionInfoRequest(input, target, undefined)) as ExtensionInfoRequest;
        chai.expect(pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches)
            .compileData).equals(result.compileData);
    });

    it("restores bundled build files filtered out of backend requests and ignores supplied overrides", () => {
        const target = extensionTestTarget();
        const bundledFiles: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "core", files: ["core.cpp", "Makefile", "certs.mk", "sdkconfig.defaults", "CMakeLists.txt"],
                dependencies: { support: "*" }
            }),
            "core.cpp": "// bundled source",
            "Makefile": "# bundled make\ninclude certs.mk",
            "certs.mk": "# bundled certs",
            "sdkconfig.defaults": "CONFIG_BUNDLED=y",
            "CMakeLists.txt": "# bundled cmake"
        };
        target.bundledpkgs.core = bundledFiles;
        target.bundledpkgs.support = {
            "pxt.json": JSON.stringify({ name: "support", files: ["support.cpp"], dependencies: {} }),
            "support.cpp": "// bundled support"
        };
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({ name: "this", files: ["main.cpp"], dependencies: { core: "*" } }),
            "main.cpp": "// project"
        };
        for (const id of Object.keys(target.bundledpkgs)) {
            for (const name of Object.keys(target.bundledpkgs[id]))
                files[`pxt_modules/${id}/${name}`] = target.bundledpkgs[id][name];
        }
        const request = createExtensionRequest(files, target, undefined);
        for (const name of ["Makefile", "certs.mk", "sdkconfig.defaults", "CMakeLists.txt"])
            chai.expect(request.packages["core"].files[name]).equals(undefined);
        chai.expect((request.packages["core"].config as pxt.PackageConfig).files)
            .deep.equals(["core.cpp", "Makefile", "certs.mk", "sdkconfig.defaults", "CMakeLists.txt"]);
        request.packages["core"].files["core.cpp"] = "// supplied override";
        request.packages["core"].files["Makefile"] = "# supplied override";
        request.packages["core"].files["certs.mk"] = "# supplied override";
        const original = JSON.stringify({ files: request, target });
        const result = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        for (const name of ["Makefile", "certs.mk", "sdkconfig.defaults", "CMakeLists.txt"])
            chai.expect(result.generatedFiles["/" + name]).equals(bundledFiles[name]);
        chai.expect(result.extensionFiles["/pxtapp/core/core.cpp"]).equals("// supplied override");
        chai.expect(result.extensionFiles["/pxtapp/support/support.cpp"]).equals("// bundled support");
        chai.expect(result.extensionFiles["/pxtapp/this/main.cpp"]).equals("// project");
        chai.expect(JSON.stringify({ files: request, target })).equals(original);
        bundledFiles["sdkconfig.defaults"] = "CONFIG_CHANGED=y";
        const changed = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        chai.expect(changed.generatedFiles["/sdkconfig.defaults"]).equals("CONFIG_CHANGED=y");
        chai.expect(changed.sha).not.equals(result.sha);
    });

    it("restores only configured build files whose dependency conditions are satisfied", () => {
        const target = extensionTestTarget();
        target.platformid = "testboard";
        const buildFiles = ["Makefile", "feature.mk", "default.mk", "sdkconfig.defaults", "CMakeLists.txt"];
        target.bundledpkgs.core = {
            "pxt.json": JSON.stringify({
                name: "core", files: buildFiles, testFiles: ["test-only.mk"],
                dependencies: {}, cppDependencies: { native: "*" },
                fileDependencies: {
                    "Makefile": "!feature",
                    "feature.mk": "feature && !native",
                    "default.mk": "!feature",
                    "sdkconfig.defaults": "!feature",
                    "CMakeLists.txt": "target:testboard && !feature"
                }
            }),
            "unlisted.mk": "# unlisted",
            "test-only.mk": "# dependency test"
        };
        for (const filename of buildFiles)
            target.bundledpkgs.core[filename] = "# bundled " + filename;
        const files: pxt.Map<string> = {
            "pxt_modules/feature/pxt.json": JSON.stringify({
                name: "feature", files: ["feature.ts"], dependencies: {}
            }),
            "pxt_modules/feature/feature.ts": "// script-only dependency",
            "pxt_modules/native/pxt.json": JSON.stringify({
                name: "native", files: ["native.c"], dependencies: {}
            }),
            "pxt_modules/native/native.c": "// C++-only dependency"
        };
        for (const filename of Object.keys(target.bundledpkgs.core))
            files["pxt_modules/core/" + filename] = target.bundledpkgs.core[filename];
        for (const hasFeature of [false, true]) {
            const dependencies: pxt.Map<string> = { core: "*" };
            if (hasFeature) dependencies.feature = "*";
            files["pxt.json"] = JSON.stringify({ name: "this", files: [], dependencies });
            const request = createExtensionRequest(files, target, undefined);
            const selected = buildFiles.filter(filename => hasFeature == (filename == "feature.mk"));
            const config = request.packages["core"].config as pxt.PackageConfig;
            chai.expect(config.files).deep.equals(selected);
            if (hasFeature) {
                chai.expect(request.packages.this.dependencies.feature).equals("feature");
                chai.expect(request.packages.feature.config.files).deep.equals([]);
                chai.expect(request.packages.feature.files).deep.equals({});
            } else {
                chai.expect(request.packages.feature).equals(undefined);
            }
            for (const filename of buildFiles)
                chai.expect(request.packages["core"].files[filename]).equals(undefined);
            for (const input of [files, request]) {
                const result = pxt.cpp.getExtensionInfo(createExtensionInput(input, target, undefined, request.variant), target, request.variant, host);
                for (const filename of buildFiles.concat("unlisted.mk", "test-only.mk")) {
                    chai.expect(result.generatedFiles["/" + filename], filename).equals(
                        selected.indexOf(filename) >= 0 ? target.bundledpkgs.core[filename] : undefined
                    );
                }
            }
        }
    });

    it("preserves resolved bundle sources across runtime and C++ dependency edges", () => {
        for (const [field, wrapper] of [
            ["dependencies", "aWrapper"], ["dependencies", "zWrapper"],
            ["cppDependencies", "aWrapper"], ["cppDependencies", "zWrapper"]
        ]) {
            const target = extensionTestTarget();
            const files: pxt.Map<string> = {
                "pxt.json": JSON.stringify({
                    name: "project", dependencies: {}, files: [],
                    [field]: { [wrapper]: "*", core: "embed:core---board" }
                }),
                [`pxt_modules/${wrapper}/pxt.json`]: JSON.stringify({
                    name: wrapper, dependencies: { core: "*" }, files: []
                }),
                "pxt_modules/core/pxt.json": JSON.stringify({
                    name: "core", dependencies: {}, files: ["native.c", "Makefile", "part.mk"]
                }),
                "pxt_modules/core/native.c": "// native"
            };
            for (const id of ["core", "core---board"]) {
                target.bundledpkgs[id] = {
                    "pxt.json": files["pxt_modules/core/pxt.json"],
                    "Makefile": "# " + id, "part.mk": "# fragment " + id
                };
            }
            const direct = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
            const request = createExtensionRequest(files, target, undefined);
            chai.expect(request.packages.core.source.version).equals("embed:core---board");
            chai.expect(request.packages.core.bundleId).equals("core---board");
            const prepared = pxt.cpp.getExtensionInfo(
                request, target, request.variant, host, request.compileSwitches
            );
            chai.expect(direct.generatedFiles["/Makefile"], field).equals("# core---board");
            chai.expect(direct.generatedFiles["/part.mk"], field).equals("# fragment core---board");
            chai.expect(prepared.compileData, field).equals(direct.compileData);
        }
    });

    it("preserves local provenance independently of opaque IDs, aliases and trusted bundle identity", () => {
        const target = extensionTestTarget();
        target.bundledpkgs["core---board"] = { "Makefile": "# trusted makefile" };
        const input: pxt.packageUtils.ExtensionInfoOptions = {
            rootId: "project:1",
            packages: {
                "project:1": {
                    config: { name: "project", files: [], dependencies: {} },
                    files: {}, source: { version: "file:." }, nativeName: "this",
                    dependencies: {}, cppDependencies: { "native-alias": "resolved:42" }
                },
                "resolved:42": {
                    config: { name: "display-name", files: ["native.cpp", "Makefile"], dependencies: {} },
                    files: { "native.cpp": "// native", "Makefile": "# untrusted makefile" },
                    source: { version: "embed:core---board" }, nativeName: "native-library",
                    bundleId: "core---board", dependencies: {}, cppDependencies: {}
                }
            }
        };
        const bundled = pxt.cpp.getExtensionInfo(input, target, undefined, host);
        chai.expect(bundled.onlyPublic).equals(true);
        input.packages["resolved:42"].source.version = "file:../linked-library";
        const local = pxt.cpp.getExtensionInfo(input, target, undefined, host);
        chai.expect(local.compileData).equals(bundled.compileData);
        chai.expect(local.onlyPublic).equals(false);
        const request = JSON.parse(pxt.cpp.createExtensionInfoRequest(input, target, undefined)) as ExtensionInfoRequest;
        chai.expect(request.packages["project:1"].cppDependencies["native-alias"]).equals("resolved:42");
        chai.expect(request.packages["resolved:42"].source.version).equals("file:../linked-library");
        chai.expect(request.packages["resolved:42"].bundleId).equals("core---board");
        chai.expect(request.packages["resolved:42"].files.Makefile).equals(undefined);
        for (let replay = 0; replay < 2; replay++) {
            const result = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
            chai.expect(result.compileData).equals(local.compileData);
            chai.expect(result.onlyPublic).equals(false);
            chai.expect(result.extensionFiles["/pxtapp/native-library/native.cpp"]).equals("// native");
            chai.expect(result.generatedFiles["/Makefile"]).equals("# trusted makefile");
        }
        chai.expect(messages[messages.length - 1]).equals("Using cached extinfo");
    });

    it("retains the bundle identity of root libraries in prepared requests", () => {
        const target = extensionTestTarget();
        const files = {
            "pxt.json": JSON.stringify({
                name: "core---board", files: ["core.c", "Makefile", "board.mk"], dependencies: {}
            }),
            "core.c": "// root library",
            "Makefile": "# request copy",
            "board.mk": "# request copy"
        };
        target.bundledpkgs["core---board"] = {
            ...files, "Makefile": "# bundled makefile", "board.mk": "# bundled fragment"
        };
        const request = createExtensionRequest(files, target, undefined, "core---board");
        chai.expect(request.packages[request.rootId].bundleId).equals("core---board");
        chai.expect(request.packages[request.rootId].config.name).equals("core---board");
        chai.expect(request.packages[request.rootId].files["Makefile"]).equals(undefined);
        const results = [
            pxt.cpp.getExtensionInfo(createExtensionInput(files, target, "core---board"), target, undefined, host),
            pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches)
        ];
        for (const result of results) {
            chai.expect(result.generatedFiles["/Makefile"]).equals("# bundled makefile");
            chai.expect(result.generatedFiles["/board.mk"]).equals("# bundled fragment");
            chai.expect(result.generatedFiles["/Makefile.inc"]).contains("pxtapp/core---board/core.c");
        }
        chai.expect(results[1].compileData).equals(results[0].compileData);
    });

    it("resolves root bundle entries independently of their configuration names", () => {
        const target = extensionTestTarget();
        const buildFiles = ["Makefile", "board.mk", "missing.mk", "conditional.mk"];
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "hw", files: ["source.c"].concat(buildFiles), dependencies: {},
                fileDependencies: { "conditional.mk": "feature" }
            }),
            "source.c": "// root library"
        };
        for (const filename of buildFiles)
            files[filename] = "# request copy";
        target.bundledpkgs["hw---board"] = {
            "pxt.json": files["pxt.json"],
            "Makefile": "# bundled makefile",
            "board.mk": "# bundled fragment",
            "conditional.mk": "# conditional fragment",
            "unlisted.mk": "# unlisted fragment"
        };
        const request = createExtensionRequest(files, target, undefined, "hw---board");
        chai.expect(request.packages[request.rootId].config.name).equals("hw");
        for (const filename of buildFiles)
            chai.expect(request.packages[request.rootId].files[filename], filename).equals(undefined);
        const results = [
            pxt.cpp.getExtensionInfo(createExtensionInput(files, target, "hw---board"), target, undefined, host),
            pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches)
        ];
        for (const result of results) {
            chai.expect(result.generatedFiles["/Makefile"]).equals("# bundled makefile");
            chai.expect(result.generatedFiles["/board.mk"]).equals("# bundled fragment");
            chai.expect(result.generatedFiles["/Makefile.inc"]).contains("pxtapp/hw/source.c");
            for (const filename of ["missing.mk", "conditional.mk", "unlisted.mk"])
                chai.expect(result.generatedFiles["/" + filename], filename).equals(undefined);
        }
        chai.expect(results[1].compileData).equals(results[0].compileData);
    });

    it("uses only explicit bundle identities or exact wildcard IDs for dependency scripts", () => {
        for (const { name, version, directory, bundleId } of [
            { name: "core", version: "embed:core---board", directory: "core", bundleId: "core---board" },
            { name: "core", version: "embed:core---board", directory: "alias", bundleId: "core---board" },
            { name: "core", version: "*", directory: "core---board", bundleId: "core---board" },
            { name: "core---board", version: "*", directory: "core", bundleId: "core" },
            { name: "core---board", version: "*", directory: "alias", bundleId: undefined },
            { name: "core", version: "file:../core---board", directory: "core", bundleId: undefined },
            { name: "core", version: "file:../core---board/./", directory: "core---board", bundleId: undefined },
            { name: "core", version: "file:../../untrusted/core---board", directory: "outside", bundleId: undefined },
            { name: "core", version: "file:C:\\target\\libs\\core---board\\", directory: "core", bundleId: undefined },
            { name: "core---board", version: "github:owner/core#v1", directory: "core", bundleId: undefined },
            { name: "core---board", version: "embed:missing", directory: "core", bundleId: undefined }
        ]) {
            const target = extensionTestTarget();
            const buildFiles = ["Makefile", "board.mk", "missing.mk"];
            const config = JSON.stringify({ name, files: ["source.c"].concat(buildFiles), dependencies: {} });
            for (const id of ["core", "core---board"])
                target.bundledpkgs[id] = {
                    "pxt.json": config, "Makefile": "# " + id, "board.mk": "# fragment " + id
                };
            target.bundledpkgs["core---other"] = {
                "pxt.json": config, "Makefile": "# other makefile", "missing.mk": "# other fragment"
            };
            const files: pxt.Map<string> = {
                "pxt.json": JSON.stringify({ name: "project", files: [], dependencies: { [directory]: version } }),
                [`pxt_modules/${directory}/pxt.json`]: config,
                [`pxt_modules/${directory}/source.c`]: "// library source"
            };
            for (const filename of buildFiles)
                files[`pxt_modules/${directory}/` + filename] = "# request copy";
            const request = createExtensionRequest(files, target, undefined);
            chai.expect(request.packages[directory].source.version).equals(version);
            chai.expect(request.packages[directory].bundleId).equals(bundleId);
            for (const filename of buildFiles)
                chai.expect(request.packages[directory].files[filename], filename).equals(undefined);
            for (const input of [files, request]) {
                const result = pxt.cpp.getExtensionInfo(createExtensionInput(input, target), target, undefined, host);
                chai.expect(result.generatedFiles["/Makefile"], version).equals(bundleId ? "# " + bundleId : undefined);
                chai.expect(result.generatedFiles["/board.mk"], version).equals(bundleId ? "# fragment " + bundleId : undefined);
                chai.expect(result.generatedFiles["/missing.mk"], version).equals(undefined);
            }
            chai.expect(pxt.cpp.getExtensionInfo(request, target, undefined, host).compileData)
                .equals(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host).compileData);
        }
    });

    for (const buildEngine of ["dockermake", "dockerespidf"]) {
        it(`keeps project and dependency native files separate in ${buildEngine} requests`, () => {
            const target = extensionTestTarget();
            target.compileService.buildEngine = buildEngine;
            const sourcePath = buildEngine == "dockermake" ? "/pxtapp/" : "/main/";
            const nativeFiles = ["source.cpp", "native.h", "support.c", "startup.S"];
            for (const name of ["radio", "base", "core", "core---board"]) {
                const config = JSON.stringify({ name, files: nativeFiles.concat("Makefile"), dependencies: {} });
                target.bundledpkgs[name] = {
                    "pxt.json": config, "Makefile": "# bundled makefile", "project.mk": "# bundled fragment"
                };
                const files: pxt.Map<string> = {
                    "pxt.json": JSON.stringify({
                        name, files: nativeFiles.concat("project.mk"), dependencies: { [name]: "*" }
                    }),
                    "project.mk": "# request copy",
                    [`pxt_modules/${name}/pxt.json`]: config
                };
                for (const filename of nativeFiles) {
                    files[filename] = "// project " + filename;
                    files[`pxt_modules/${name}/` + filename] = "// dependency " + filename;
                }
                const request = createExtensionRequest(files, target, undefined);
                chai.expect(request.packages[request.rootId].bundleId).equals(undefined);
                chai.expect(request.packages[request.rootId].files["project.mk"]).equals(undefined);
                const results = [
                    pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host),
                    pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches)
                ];
                for (const result of results) {
                    for (const filename of nativeFiles) {
                        const output = filename.replace(/\.S$/, ".s");
                        const dependencyPath = filename == "native.h" && (name == "base" || /^core($|---)/.test(name))
                            ? output : name + "/" + output;
                        chai.expect(result.extensionFiles[sourcePath + "this/" + output], name + "/" + filename)
                            .equals(files[filename]);
                        chai.expect(result.extensionFiles[sourcePath + dependencyPath], name + "/" + filename)
                            .equals(files[`pxt_modules/${name}/` + filename]);
                    }
                    chai.expect(result.generatedFiles["/Makefile"]).equals("# bundled makefile");
                    chai.expect(result.generatedFiles["/project.mk"]).equals(undefined);
                    chai.expect(Buffer.from(result.compileData, "base64").toString()).not.contains("request copy");
                }
                chai.expect(results[1].compileData).equals(results[0].compileData);
            }
        });

        it(`preserves bundled root source paths in ${buildEngine} requests`, () => {
            const target = extensionTestTarget();
            target.compileService.buildEngine = buildEngine;
            const sourcePath = buildEngine == "dockermake" ? "/pxtapp/" : "/main/";
            const makefile = "SDL_OBJ := $(BUILD)/pxtapp/hw---vm/sdlmain.o\nPXT_OBJS := $(PXT_OBJS:$(SDL_OBJ)=)\n";
            target.bundledpkgs["core---vm"] = {
                "pxt.json": JSON.stringify({ name: "core---vm", files: ["Makefile"], dependencies: {} }),
                "Makefile": makefile
            };
            for (const [bundleId, name] of [["hw---vm", "hw---vm"], ["hw---board", "hw"]]) {
                const files: pxt.Map<string> = {
                    "pxt.json": JSON.stringify({
                        name, files: ["sdlmain.cpp", "native.h", "support.c", "startup.S"],
                        dependencies: { "core---vm": "*" }
                    }),
                    "sdlmain.cpp": '#include "SDL.h"\n',
                    "native.h": "// header",
                    "support.c": "// support",
                    "startup.S": "// assembly",
                    "pxt_modules/core---vm/pxt.json": target.bundledpkgs["core---vm"]["pxt.json"]
                };
                target.bundledpkgs[bundleId] = { "pxt.json": files["pxt.json"] };
                const request = createExtensionRequest(files, target, undefined, bundleId);
                const results = [
                    pxt.cpp.getExtensionInfo(createExtensionInput(files, target, bundleId), target, undefined, host),
                    pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches)
                ];
                for (const result of results) {
                    for (const filename of ["sdlmain.cpp", "native.h", "support.c", "startup.s"])
                        chai.expect(result.extensionFiles[sourcePath + name + "/" + filename], filename).not.equals(undefined);
                    chai.expect(result.generatedFiles["/Makefile"]).equals(makefile);
                    chai.expect(result.generatedFiles["/Makefile.inc"]).contains(name + "/sdlmain.cpp");
                    if (buildEngine == "dockerespidf")
                        chai.expect(result.generatedFiles["/main/CMakeLists.txt"]).contains('"' + name + '/sdlmain.cpp"');
                }
                chai.expect(results[1].compileData).equals(results[0].compileData);
                chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host)
                    .extensionFiles[sourcePath + "this/sdlmain.cpp"]).equals(files["sdlmain.cpp"]);
                delete target.bundledpkgs[bundleId];
                for (const input of [files, request])
                    chai.expect(pxt.cpp.getExtensionInfo(
                        createExtensionInput(input, target, bundleId), target, undefined, { ...host, cache: {} }
                    ).compileData).equals(results[0].compileData);
            }
        });
    }

    it("keeps root project paths and build-file selection consistent in prepared requests", () => {
        for (const bundleId of ["pxt-project", "template"]) {
            const target = extensionTestTarget();
            target.bundledpkgs[bundleId] = {
                "pxt.json": JSON.stringify({ name: "pxt-project", files: ["Makefile"], dependencies: {} }),
                "Makefile": "# bundled makefile"
            };
            target.bundledpkgs["pxt-project-"] = {
                "pxt.json": JSON.stringify({ name: "pxt-project-", files: [], dependencies: {} })
            };
            const files: pxt.Map<string> = {
                "source.c": "// project source",
                "Makefile": "# request copy"
            };
            for (const configFiles of [["source.c"], ["source.c", "Makefile"]]) {
                files["pxt.json"] = JSON.stringify({ name: "My project", files: configFiles, dependencies: {} });
                const request = createExtensionRequest(files, target, undefined);
                chai.expect(request.packages[request.rootId].files["Makefile"]).equals(undefined);
                for (const input of [files, request]) {
                    const result = pxt.cpp.getExtensionInfo(createExtensionInput(input, target), target, undefined, host);
                    chai.expect(result.generatedFiles["/Makefile"]).equals(undefined);
                    chai.expect(result.extensionFiles["/pxtapp/this/source.c"]).equals(files["source.c"]);
                }
                chai.expect(pxt.cpp.getExtensionInfo(request, target, undefined, host).compileData)
                    .equals(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host).compileData);
            }
        }
    });

    it("selects shared-name root bundles only by exact bundle IDs", () => {
        const target = extensionTestTarget();
        const config: pxt.PackageConfig = {
            name: "hw", files: ["source.c", "Makefile"], dependencies: {},
            fileDependencies: { "Makefile": "feature" }
        };
        for (const id of ["hw---first", "hw---second"])
            target.bundledpkgs[id] = { "pxt.json": JSON.stringify(config), "Makefile": "# " + id };
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify(config), "source.c": "// library source", "Makefile": "# request copy",
            "pxt_modules/feature/pxt.json": JSON.stringify({ name: "feature", files: [], dependencies: {} })
        };
        for (const enabled of [false, true]) {
            config.dependencies = enabled ? { feature: "*" } : {};
            files["pxt.json"] = JSON.stringify(config);
            for (const rootBundleId of [undefined, "hw---first", "hw---second"]) {
                const request = createExtensionRequest(files, target, undefined, rootBundleId);
                chai.expect(request.packages[request.rootId].bundleId).equals(rootBundleId);
                chai.expect(request.packages[request.rootId].files["Makefile"]).equals(undefined);
                const results = [
                    pxt.cpp.getExtensionInfo(createExtensionInput(files, target, rootBundleId), target, undefined, host),
                    pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches)
                ];
                for (const result of results) {
                    chai.expect(result.generatedFiles["/Makefile"]).equals(
                        enabled && rootBundleId ? "# " + rootBundleId : undefined
                    );
                    const nativeName = rootBundleId ? "hw" : "this";
                    chai.expect(result.extensionFiles["/pxtapp/" + nativeName + "/source.c"]).equals(files["source.c"]);
                }
                chai.expect(results[1].compileData).equals(results[0].compileData);
            }
        }
    });

    it("rejects missing resolved packages and malformed identity or provenance records", () => {
        const target = extensionTestTarget();
        const valid = createExtensionInput(extensionTestFiles(), target);
        for (const [mutation, error] of [
            ["input.rootId = 'missing'", "extension missing is missing package info"],
            ["input.packages.this.dependencies.core = 'missing'", "extension missing is missing package info"],
            ["input.packages.this.cppDependencies.core = 1", "Invalid extension dependency ID"],
            ["input.rootId = null", "Invalid extension package input"],
            ["input.packages = []", "Invalid extension package input"],
            ["input.packages.this.source.version = {}", "Invalid package info"],
            ["input.packages.this.source = null", "Invalid package info"],
            ["input.packages.this.nativeName = ''", "Invalid package info"],
            ["input.packages.this.bundleId = ['core']", "Invalid package info"],
            ["input.packages.this.bundleId = ''", "Invalid package info"],
            ["input.packages = Object.create(input.packages)", "extension this is missing package info"]
        ]) {
            for (const expression of [
                "getExtensionInfo(input, target, undefined, host)",
                "createExtensionInfoRequest(input, target, undefined)"
            ]) {
                chai.expect(() => vm.runInNewContext(mutation + ";" + expression, {
                    getExtensionInfo: pxt.cpp.getExtensionInfo,
                    createExtensionInfoRequest: pxt.cpp.createExtensionInfoRequest,
                    input: pxt.Util.clone(valid), target, host
                })).throws(error);
            }
        }
    });

    for (const buildEngine of ["dockermake", "dockerespidf", "codal", "platformio", "yotta"]) {
        it(`preserves root header layout in prepared ${buildEngine} requests`, () => {
            const target = extensionTestTarget();
            target.compileService.buildEngine = buildEngine;
            if (buildEngine == "platformio")
                target.compileService.platformioIni = ["[env:test]"];
            const buildFiles = ["Makefile", "board.mk", "sdkconfig.defaults", "CMakeLists.txt"];
            for (const name of ["base", "core", "core---board", "base-board", "core-board", "My project"]) {
                const files: pxt.Map<string> = {
                    "pxt.json": JSON.stringify({
                        name, files: ["pxt.h", "include/board.h", "main.cpp"].concat(buildFiles), dependencies: {}
                    }),
                    "pxt.h": "// root header",
                    "include/board.h": "// nested header",
                    "main.cpp": '#include "pxt.h"\n' + extensionTestFiles()["main.cpp"]
                };
                for (const filename of buildFiles)
                    files[filename] = "# request copy";
                target.bundledpkgs[name] = { "pxt.json": files["pxt.json"] };
                for (const rootBundleId of name == "My project" ? [undefined] : [undefined, name]) {
                    const request = createExtensionRequest(files, target, undefined, rootBundleId);
                    const direct = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, rootBundleId), target, undefined, host);
                    const prepared = pxt.cpp.getExtensionInfo(
                        request, target, request.variant, host, request.compileSwitches
                    );
                    chai.expect(prepared.extensionFiles, name).deep.equals(direct.extensionFiles);
                    chai.expect(prepared.generatedFiles, name).deep.equals(direct.generatedFiles);
                    chai.expect(prepared.compileData, name).equals(direct.compileData);
                    chai.expect(prepared.sha, name).equals(direct.sha);
                    const nativeName = rootBundleId || "this";
                    const mainPath = Object.keys(direct.extensionFiles).find(filename => filename.endsWith("/" + nativeName + "/main.cpp"));
                    chai.expect(mainPath, name).not.equals(undefined);
                    const sourcePath = mainPath.slice(0, -nativeName.length - "/main.cpp".length);
                    const headerPath = nativeName == "base" || /^core($|---)/.test(nativeName) ? "" : nativeName + "/";
                    chai.expect(direct.extensionFiles[sourcePath + headerPath + "pxt.h"], name).equals(files["pxt.h"]);
                    for (const filename of buildFiles) {
                        chai.expect(request.packages[request.rootId].files[filename], filename).equals(undefined);
                        chai.expect(direct.generatedFiles["/" + filename], filename).equals(undefined);
                        chai.expect(prepared.generatedFiles["/" + filename], filename).equals(undefined);
                    }
                }
            }
        });
    }

    it("does not reuse stale or caller-mutated results for changed native inputs", () => {
        const target = extensionTestTarget();
        target.bundledpkgs.core = {
            "pxt.json": JSON.stringify({ name: "core", files: ["Makefile"], dependencies: {} }),
            "Makefile": "# first"
        };
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.files.push("source.c", "startup.S");
        config.dependencies.core = "*";
        files["pxt.json"] = JSON.stringify(config);
        files["pxt_modules/core/pxt.json"] = target.bundledpkgs.core["pxt.json"];
        files["source.c"] = "// first";
        files["startup.S"] = "// assembly";
        const first = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        first.generatedFiles["/pxtapp/pxtconfig.h"] = "caller mutation";
        const cached = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        cached.generatedFiles["/pxtapp/pxtconfig.h"] = "cache hit mutation";
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host)
            .generatedFiles["/pxtapp/pxtconfig.h"]).not.equals("caller mutation");
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host)
            .generatedFiles["/pxtapp/pxtconfig.h"]).not.equals("cache hit mutation");
        files["source.c"] = "// second";
        const changedSource = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(changedSource.sha).not.equals(first.sha);
        target.bundledpkgs.core["Makefile"] = "# second";
        const changedMakefile = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(changedMakefile.sha).not.equals(changedSource.sha);
        target.compileService.gittag = "v2";
        const second = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(second.sha).not.equals(changedMakefile.sha);
        chai.expect(second.extensionFiles["/pxtapp/this/source.c"]).equals("// second");
        chai.expect(second.extensionFiles["/pxtapp/this/startup.s"]).equals("// assembly");
        chai.expect(second.generatedFiles["/Makefile"]).equals("# second");
        chai.expect(second.generatedFiles["/Makefile.inc"]).contains("pxtapp/this/source.c");
    });

    for (const buildEngine of ["dockermake", "dockerespidf"]) {
        const buildFile = buildEngine == "dockermake" ? "Makefile.inc" : "CMakeLists.txt";
        it(`requires ${buildFile} paths to use portable path characters`, () => {
            const target = extensionTestTarget();
            target.compileService.buildEngine = buildEngine;
            target.bundledpkgs.core = {
                "pxt.json": JSON.stringify({
                    name: "core", files: buildEngine == "dockermake" ? ["core.h", "Makefile"] : ["core.h"],
                    dependencies: {}
                }),
                "core.h": "// core header",
                "Makefile": "# bundled makefile"
            };
            const unsupported = Array.from("$(){}`;&|#:=%*?\\\"' \t\r\n")
                .map(ch => "name" + ch + "part")
                .concat("/absolute", "../parent", "nested/../../parent", "nested//empty");
            const check = (name: string, filename: string): void => {
                const files: pxt.Map<string> = {
                    "pxt.json": JSON.stringify({ name: "project", files: [], dependencies: { native: "*", core: "*" } }),
                    "pxt_modules/core/pxt.json": target.bundledpkgs.core["pxt.json"],
                    "pxt_modules/core/core.h": target.bundledpkgs.core["core.h"],
                    "pxt_modules/core/Makefile": target.bundledpkgs.core["Makefile"],
                    "pxt_modules/native/pxt.json": JSON.stringify({ name, files: [filename], dependencies: {} }),
                    ["pxt_modules/native/" + filename]: "// native source"
                };
                for (const rootBundleId of [undefined, "native"]) {
                    const inputFiles = rootBundleId ? {
                        ...files,
                        "pxt.json": JSON.stringify({ name, files: [filename], dependencies: { core: "*" } }),
                        [filename]: "// root source"
                    } : files;
                    target.bundledpkgs.native = { "pxt.json": files["pxt_modules/native/pxt.json"] };
                    const request = createExtensionRequest(inputFiles, target, undefined, rootBundleId);
                    for (const input of [inputFiles, request]) {
                        chai.expect(
                            () => pxt.cpp.getExtensionInfo(createExtensionInput(input, target, request.packages[request.rootId].bundleId), target, undefined, host, request.compileSwitches),
                            JSON.stringify({ name, filename, rootBundleId })
                        ).throws("Invalid native file path for " + buildFile);
                    }
                }
            };
            const extensions = buildEngine == "dockermake" ? [".c", ".cpp", ".h", ".s", ".S"] : [".c", ".cpp", ".s", ".S"];
            for (const value of unsupported) {
                check(value, "source.c");
                for (const ext of extensions)
                    check("native", value + ext);
            }
        });
    }

    it("preserves nested native paths and variant package names in CMakeLists.txt", () => {
        const target = extensionTestTarget();
        target.compileService.buildEngine = "dockerespidf";
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "My project", files: ["./src/Native-1.2.cpp"], dependencies: { hw: "*" }
            }),
            "./src/Native-1.2.cpp": "// root source",
            "pxt_modules/hw---Board_1.2/pxt.json": JSON.stringify({
                name: "hw---Board_1.2", files: ["src/native.c", "startup/Board.S"], dependencies: {}
            }),
            "pxt_modules/hw---Board_1.2/src/native.c": "// C source",
            "pxt_modules/hw---Board_1.2/startup/Board.S": "// assembly"
        };
        const request = createExtensionRequest(files, target, undefined);
        const result = pxt.cpp.getExtensionInfo(request, target, undefined, host, request.compileSwitches);
        chai.expect(result.generatedFiles["/Makefile"]).equals(undefined);
        const cmake = result.generatedFiles["/main/CMakeLists.txt"];
        chai.expect(cmake).contains('"this/./src/Native-1.2.cpp"');
        chai.expect(cmake).contains('"hw---Board_1.2/src/native.c"');
        chai.expect(cmake).contains('"hw---Board_1.2/startup/Board.s"');
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host).compileData).equals(result.compileData);
    });

    it("preserves nested native paths and variant package names in Makefile.inc", () => {
        const target = extensionTestTarget();
        target.bundledpkgs.core = {
            "pxt.json": JSON.stringify({ name: "core", files: ["Makefile"], dependencies: {} }),
            "Makefile": "# bundled makefile"
        };
        const filenames = ["./src/Native-1.2.cpp", "inc/Native_1.h", "src/native.c", "startup/Board.S"];
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "hw---Board_1.2", files: filenames, dependencies: { core: "*" }
            }),
            "pxt_modules/core/pxt.json": target.bundledpkgs.core["pxt.json"]
        };
        for (const filename of filenames)
            files[filename] = "// native source";
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        const makefile = result.generatedFiles["/Makefile.inc"];
        chai.expect(makefile).contains("PXT_C = pxtapp/this/src/native.c\n");
        chai.expect(makefile).contains("PXT_CPP = pxtapp/this/./src/Native-1.2.cpp ");
        chai.expect(makefile).contains("PXT_S = pxtapp/this/startup/Board.s\n");
        chai.expect(makefile).contains("pxtapp/this/inc/Native_1.h");
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host)).deep.equals(result);
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.name = "hw board";
        files["pxt.json"] = JSON.stringify(config);
        chai.expect(pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host).compileData).equals(result.compileData);
    });

    it("resolves build files through bundled packages", () => {
        const target = extensionTestTarget();
        target.bundledpkgs.core = {
            "pxt.json": JSON.stringify({ name: "core", files: ["Makefile", "extra.mk"], dependencies: {} }),
            "Makefile": "# bundled makefile"
        };
        const buildFiles = ["Makefile", "extra.mk", "sdkconfig.defaults", "CMakeLists.txt"];
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: ["main.c"].concat(buildFiles), dependencies: { core: "*", ext: "*" }
            }),
            "main.c": "// project",
            "pxt_modules/core/pxt.json": target.bundledpkgs.core["pxt.json"],
            "pxt_modules/core/Makefile": "# request copy",
            "pxt_modules/core/extra.mk": "# request copy",
            "pxt_modules/ext/pxt.json": JSON.stringify({ name: "ext", files: buildFiles, dependencies: {} })
        };
        for (const filename of buildFiles) {
            files[filename] = "# request copy";
            files["pxt_modules/ext/" + filename] = "# request copy";
        }
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(result.generatedFiles["/Makefile"]).equals("# bundled makefile");
        for (const filename of buildFiles.slice(1))
            chai.expect(result.generatedFiles["/" + filename], filename).equals(undefined);
        chai.expect(Buffer.from(result.compileData, "base64").toString()).not.contains("request copy");

        delete target.bundledpkgs.core;
        const unbundled = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        for (const filename of buildFiles)
            chai.expect(unbundled.generatedFiles["/" + filename], filename).equals(undefined);
        chai.expect(unbundled.generatedFiles["/Makefile.inc"]).equals(undefined);
    });

    it("reports configuration conflicts with package identifiers", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "project", files: [], dependencies: { a: "*", b: "*" }
            }),
            "pxt_modules/a/pxt.json": JSON.stringify({
                name: "a", files: [], dependencies: {}, yotta: { config: { setting: 1 } }
            }),
            "pxt_modules/b/pxt.json": JSON.stringify({
                name: "b", files: [], dependencies: {}, yotta: { config: { setting: 2 } }
            })
        };
        let conflict: pxt.cpp.PkgConflictError;
        try {
            pxt.cpp.getExtensionInfo(createExtensionInput(files, extensionTestTarget()), extensionTestTarget(), undefined, host);
        } catch (e) {
            if (!(e instanceof pxt.cpp.PkgConflictError)) throw e;
            conflict = e;
        }
        chai.assert.isDefined(conflict);
        chai.expect(conflict.pkg0Id).equals("a");
        chai.expect(conflict.pkg1Id).equals("b");
        chai.expect(conflict.settingName).equals("setting");
    });

    it("excludes project metadata and script contents while preserving JavaScript-only dependency identities", () => {
        const files = extensionTestFiles();
        const target = extensionTestTarget();
        const original = JSON.stringify({ files, target });
        const first = createExtensionRequest(files, target, undefined);
        const firstInfo = pxt.cpp.getExtensionInfo(first, target, first.variant, host, first.compileSwitches);
        chai.expect(JSON.stringify({ files, target })).equals(original);
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.name = "renamed project";
        config.description = "New description";
        config.preferredEditor = "pyprj";
        config.files.push("main.ts", "main.blocks");
        config.dependencies.script = "github:owner/script#v2";
        files["pxt.json"] = JSON.stringify(config);
        files["main.ts"] = "changed TypeScript";
        files["main.blocks"] = "changed blocks";
        files["pxt_modules/script/pxt.json"] = JSON.stringify({
            name: "script", description: "JavaScript only", files: ["script.ts"], dependencies: {}, utf8: true
        });
        files["pxt_modules/script/script.ts"] = "script contents";
        target.name = "Renamed target";
        target.appTheme = { accentColor: "#ffffff" };
        target.bundledpkgs.script = { "main.ts": "unrelated" };
        const second = createExtensionRequest(files, target, undefined);
        chai.expect(Object.keys(second)).deep.equals(["compileSwitches", "packages", "rootId", "target", "variant", "versions"]);
        chai.expect(second.target).equals("extension-test");
        chai.expect(second.versions.target).equals("1.0.0");
        chai.expect(second.packages.this.dependencies.script).equals("script");
        chai.expect(second.packages.script.source.version).equals("github:owner/script#v2");
        chai.expect(second.packages.script.files).deep.equals({});
        chai.expect(second.packages.this.config).deep.equals(first.packages.this.config);
        chai.expect(Object.keys(second.packages.this.files)).deep.equals(["main.cpp"]);
        chai.expect(JSON.stringify(second)).not.contains("script contents").and.not.contains("changed TypeScript");
        const info = pxt.cpp.getExtensionInfo(second, target, second.variant, host, second.compileSwitches);
        chai.expect(info.compileData).equals(firstInfo.compileData);
        chai.expect(info.extensionFiles["/pxtapp/this/main.cpp"]).equals(files["main.cpp"]);
        chai.expect(info.shimsDTS).contains("function run(value?: int32): int32;");
    });

    it("canonicalizes request maps but preserves native file order", () => {
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.yotta = { config: { z: 1, a: 2 } };
        config.files.push("second.cpp");
        files["pxt.json"] = JSON.stringify(config);
        files["second.cpp"] = "// second";
        const target = extensionTestTarget();
        const first = createExtensionRequest(files, target, undefined);
        config.yotta = { config: { a: 2, z: 1 } };
        const reordered: pxt.Map<string> = {
            "second.cpp": files["second.cpp"],
            "main.cpp": files["main.cpp"],
            "pxt.json": JSON.stringify({ files: config.files, dependencies: {}, name: config.name,
                yotta: config.yotta })
        };
        chai.expect(JSON.stringify(createExtensionRequest(reordered, target, "")))
            .equals(JSON.stringify(first));
        config.files.reverse();
        reordered["pxt.json"] = JSON.stringify(config);
        chai.expect(JSON.stringify(createExtensionRequest(reordered, target, "")))
            .not.equals(JSON.stringify(first));
    });

    it("warns about legacy package fields without changing native output or request keys", () => {
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.dependencies = { script: "*", native: "*" };
        files["pxt.json"] = JSON.stringify(config);
        files["pxt_modules/script/pxt.json"] = JSON.stringify({
            name: "script", files: ["script.ts"], dependencies: {}
        });
        files["pxt_modules/native/pxt.json"] = JSON.stringify({
            name: "native", files: ["native.cpp"], dependencies: {}
        });
        files["pxt_modules/native/native.cpp"] = "// native";
        const target = extensionTestTarget();
        const cleanRequest = createExtensionRequest(files, target, "");
        const cleanResult = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, ""), target, "", host);

        const filenames = ["pxt.json", "pxt_modules/script/pxt.json", "pxt_modules/native/pxt.json"];
        const warnings: string[] = [];
        for (const filename of filenames) {
            files[filename] = JSON.stringify({
                ...JSON.parse(files[filename]),
                npmDependencies: { obsolete: "1.0.0" },
                platformio: { dependencies: { obsolete: "1.0.0" } }
            });
            for (const field of ["npmDependencies", "platformio"])
                warnings.push(`${filename}: "${field}" is no longer supported and will be ignored.`);
        }
        const snapshot = JSON.stringify(files);
        messages.length = 0;
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, ""), target, "", host);
        chai.expect(result).deep.equals(cleanResult);
        chai.expect(messages.filter(message => message.includes("no longer supported")).sort()).deep.equals(warnings.sort());
        chai.expect(messages[messages.length - 1]).equals("Using cached extinfo");
        chai.expect(JSON.parse(result.generatedFiles["/package.json"]).dependencies).deep.equals({});

        const request = createExtensionRequest(files, target, "");
        chai.expect(JSON.stringify(request)).equals(JSON.stringify(cleanRequest));
        chai.expect(request.packages.script.config.files).deep.equals([]);
        chai.expect(request.packages.script.files).deep.equals({});
        chai.expect(JSON.stringify(files)).equals(snapshot);
    });

    it("preserves target-level PlatformIO dependencies while ignoring legacy package fields", () => {
        const target = extensionTestTarget();
        target.compileService = {
            serviceId: "platformio", gittag: "v1", buildEngine: "platformio",
            platformioIni: ["[env:test]", "lib_deps =", "  vendor/target-lib@1.0.0"]
        };
        const files = extensionTestFiles();
        files["pxt.json"] = JSON.stringify({
            ...JSON.parse(files["pxt.json"]),
            name: "this",
            npmDependencies: { obsolete: "1.0.0" },
            platformio: { dependencies: { obsolete: "1.0.0" } }
        });
        const result = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, ""), target, "", host);
        chai.expect(result.generatedFiles["/platformio.ini"])
            .equals(target.compileService.platformioIni.join("\n") + "\n");
        chai.expect(result.platformio.dependencies).deep.equals({});
        chai.expect(messages.filter(message => message.includes("no longer supported")).length).equals(2);
        const request = createExtensionRequest(files, target, "");
        chai.expect(pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches))
            .deep.equals(result);
    });

    it("includes effective compile switches without mutating the target", () => {
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.name = "this";
        files["pxt.json"] = JSON.stringify(config);
        const target = extensionTestTarget();
        target.compile.switches = { boxDebug: true, profile: true };
        const variant = extensionTestTarget();
        variant.compile.switches = { profile: false, numFloat: true };
        target.variants = { board: variant };
        const original = JSON.stringify(target);

        const request = createExtensionRequest(files, target, "board");
        chai.expect(request.compileSwitches).deep.equals({ boxDebug: true, numFloat: true, profile: false });
        chai.expect(JSON.stringify(target)).equals(original);
        const expected = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        chai.expect(expected.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_BOX_DEBUG 1");
        chai.expect(expected.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_USE_FLOAT 1");
        chai.expect(expected.generatedFiles["/pxtapp/pxtconfig.h"]).not.contains("#define PXT_PROFILE 1");

        target.compile.switches = { profile: true, boxDebug: true };
        variant.compile.switches = { numFloat: true, profile: false };
        chai.expect(JSON.stringify(createExtensionRequest(files, target, "board")))
            .equals(JSON.stringify(request));
        variant.compile.switches.profile = true;
        chai.expect(JSON.stringify(createExtensionRequest(files, target, "board")))
            .not.equals(JSON.stringify(request));
        chai.expect(request.compileSwitches.profile).equals(false);
    });

    it("uses request compile switches instead of backend target defaults", () => {
        const target = extensionTestTarget();
        target.compile.switches = { profile: true, gcDebug: true };
        const variant = extensionTestTarget();
        variant.compile.switches = { profile: false, boxDebug: true, numFloat: true };
        target.variants = { board: variant };
        const request = createExtensionRequest(extensionTestFiles(), target, "board");
        chai.expect(request.compileSwitches).deep.equals({
            profile: false, boxDebug: true, gcDebug: true, numFloat: true
        });

        target.compile.switches = { profile: true };
        variant.compile.switches = { profile: true };
        const original = JSON.stringify({ target, request });
        Object.freeze(request.compileSwitches);
        const result = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        const config = result.generatedFiles["/pxtapp/pxtconfig.h"];
        chai.expect(config).contains("#define PXT_BOX_DEBUG 1");
        chai.expect(config).contains("#define PXT_GC_DEBUG 1");
        chai.expect(config).contains("#define PXT_USE_FLOAT 1");
        chai.expect(config).not.contains("#define PXT_PROFILE 1");

        const defaults = pxt.cpp.getExtensionInfo(request, target, request.variant, host);
        chai.expect(defaults.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_PROFILE 1");
        chai.expect(defaults.generatedFiles["/pxtapp/pxtconfig.h"]).not.contains("#define PXT_BOX_DEBUG 1");
        chai.expect(defaults.sha).not.equals(result.sha);

        const empty = pxt.cpp.getExtensionInfo(request, target, request.variant, host, {});
        chai.expect(empty.generatedFiles["/pxtapp/pxtconfig.h"]).not.contains("#define PXT_PROFILE 1");
        chai.expect(empty.generatedFiles["/pxtapp/pxtconfig.h"]).not.contains("#define PXT_BOX_DEBUG 1");
        chai.expect(empty.sha).not.equals(defaults.sha);
        chai.expect(pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches))
            .deep.equals(result);
        chai.expect(messages[messages.length - 1]).equals("Using cached extinfo");
        chai.expect(JSON.stringify({ target, request })).equals(original);
    });

    it("includes inherited compile switches with and without a variant compile override", () => {
        const files = extensionTestFiles();
        const target = extensionTestTarget();
        target.compile.switches = { profile: true };
        let request = createExtensionRequest(files, target, undefined);
        chai.expect(request.compileSwitches).deep.equals({ profile: true });

        target.variants = { board: extensionTestTarget() };
        delete target.variants.board.compile;
        request = createExtensionRequest(files, target, "board");
        chai.expect(request.compileSwitches).deep.equals({ profile: true });
    });

    it("includes target identity and version in requests", () => {
        const target = extensionTestTarget();
        const request = createExtensionRequest(extensionTestFiles(), target, "");
        target.versions.target = "2.0.0";
        chai.expect(request.target).equals("extension-test");
        chai.expect(request.versions.target).equals("1.0.0");
        chai.expect(request.compileSwitches).deep.equals({});
    });

    it("preserves conditions and native dependencies through JavaScript-only wrappers", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "this", files: ["main.cpp", "excluded.cpp"], dependencies: { wrapper: "*" },
                fileDependencies: { "main.cpp": "wrapper && !hw && target:board", "excluded.cpp": "hw" }
            }),
            "main.cpp": "// root",
            "excluded.cpp": "// excluded",
            "pxt_modules/wrapper/pxt.json": JSON.stringify({
                name: "wrapper", files: ["wrapper.ts"], dependencies: {}, cppDependencies: { hw: "embed:hw" }
            }),
            "pxt_modules/hw---board/pxt.json": JSON.stringify({
                name: "hw", files: ["hw.cpp"], dependencies: {},
                fileDependencies: { "hw.cpp": "wrapper && !hw" }
            }),
            "pxt_modules/hw---board/hw.cpp": extensionTestFiles()["main.cpp"]
        };
        const target = extensionTestTarget();
        target.platformid = "board";
        const expected = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(expected.extensionFiles["/pxtapp/this/main.cpp"]).equals("// root");
        const request = createExtensionRequest(files, target, undefined);
        chai.expect(request.packages.wrapper.cppDependencies.hw).equals("hw---board");
        chai.expect(request.packages.wrapper.files).deep.equals({});
        chai.expect(request.packages[request.rootId].files["excluded.cpp"]).equals(undefined);
        chai.expect(pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches))
            .deep.equals(expected);
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.fileDependencies["main.cpp"] = "!wrapper";
        files["pxt.json"] = JSON.stringify(config);
        const changed = createExtensionRequest(files, target, undefined);
        chai.expect(changed.packages[changed.rootId].files["main.cpp"]).equals(undefined);
        chai.expect(JSON.stringify(changed)).not.equals(JSON.stringify(request));
    });

    it("preserves variant disabling without promoting transitive disabled packages to direct runtime dependencies", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({ name: "this", files: ["main.cpp"], dependencies: { wrapper: "*" } }),
            "main.cpp": "// enabled root",
            "pxt_modules/wrapper/pxt.json": JSON.stringify({
                name: "wrapper", files: [], dependencies: { disabled: "*" }
            }),
            "pxt_modules/disabled/pxt.json": JSON.stringify({
                name: "disabled", files: ["disabled.cpp"], dependencies: {}, disablesVariants: ["board"]
            }),
            "pxt_modules/disabled/disabled.cpp": "// disabled"
        };
        const target = extensionTestTarget();
        target.variants = { board: extensionTestTarget() };
        const expected = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "board"), target, "board", host);
        const request = createExtensionRequest(files, target, "board");
        const result = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        chai.expect(result).deep.equals(expected);
        chai.expect(result.disabledDeps).equals("disabled, wrapper");
        chai.expect(result.extensionFiles["/pxtapp/this/main.cpp"]).equals("// enabled root");
    });

    it("keeps build configuration, test files and utf8 contributions from packages without C++", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({
                name: "this", files: [], testFiles: ["test.cpp"],
                dependencies: { settings: "*", utf8: "*" }, testDependencies: { test: "*", unavailable: "*" }
            }),
            "test.cpp": "// native test",
            "pxt_modules/settings/pxt.json": JSON.stringify({
                name: "settings", files: [], dependencies: {}, yotta: { config: { codal: { feature: true } } }
            }),
            "pxt_modules/utf8/pxt.json": JSON.stringify({
                name: "utf8", files: ["main.ts"], dependencies: {}, utf8: true
            }),
            "pxt_modules/test/pxt.json": JSON.stringify({
                name: "test", files: ["test.c", "startup.S", "Makefile", "dal.d.ts"], dependencies: {}
            }),
            "pxt_modules/test/test.c": "// C",
            "pxt_modules/test/startup.S": "// assembly",
            "pxt_modules/test/Makefile": "# make",
            "pxt_modules/test/dal.d.ts": "declare const enum DAL {\n VALUE = 1,\n}"
        };
        const target = extensionTestTarget();
        target.compile.utf8 = false;
        target.compileService = { serviceId: "codal", gittag: "v1", buildEngine: "codal" };
        const expected = pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host);
        chai.expect(JSON.parse(expected.generatedFiles["/codal.json"]).definitions.DEVICE_FEATURE).equals(true);
        const request = createExtensionRequest(files, target, undefined);
        chai.expect(request.packages.utf8.config.utf8).equals(true);
        chai.expect(request.packages.utf8.files).deep.equals({});
        chai.expect(request.packages["test"].files["test.c"]).equals("// C");
        chai.expect(request.packages["test"].files["startup.S"]).equals("// assembly");
        chai.expect(request.packages["test"].files["dal.d.ts"]).contains("enum DAL");
        chai.expect(target.compile.utf8).equals(false);
    });

    it("retains utf8 from source-free and disabled packages for a variant with utf8 disabled", () => {
        const files: pxt.Map<string> = {
            "pxt.json": JSON.stringify({ name: "this", files: ["main.cpp"], dependencies: { feature: "*" } }),
            "main.cpp": "// root",
            "pxt_modules/feature/pxt.json": JSON.stringify({
                name: "feature", files: [], dependencies: {}, utf8: true, disablesVariants: ["board"]
            })
        };
        const target = extensionTestTarget();
        const variant = extensionTestTarget();
        variant.compile.utf8 = false;
        target.variants = { board: variant };
        const expected = pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "board"), target, "board", host);
        const request = createExtensionRequest(files, target, "board");
        const result = pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches);
        chai.expect(result).deep.equals(expected);
        chai.expect(result.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_UTF8 1");
    });

    it("keys requests by target identity and version as well as native inputs", () => {
        const files = extensionTestFiles();
        const target = extensionTestTarget();
        const hash = () => crypto.createHash("sha256").update(JSON.stringify(
            createExtensionRequest(files, target, undefined)
        )).digest("hex");
        let previous = hash();
        files["main.cpp"] += "\n// changed native source";
        chai.expect(hash()).not.equals(previous);
        previous = hash();
        target.compileService.gittag = "v2";
        chai.expect(hash()).equals(previous);
        target.versions.target = "2.0.0";
        chai.expect(hash()).not.equals(previous);
        previous = hash();
        target.id = "other-target";
        chai.expect(hash()).not.equals(previous);
        previous = hash();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.yotta = { config: { native: true } };
        files["pxt.json"] = JSON.stringify(config);
        chai.expect(hash()).not.equals(previous);
        delete files["main.cpp"];
        const request = createExtensionRequest(files, target, undefined);
        chai.expect(() => pxt.cpp.getExtensionInfo(request, target, request.variant, host, request.compileSwitches))
            .throws("C++ file main.cpp is missing");
        chai.expect(() => createExtensionRequest(files, target, "missing"))
            .throws("Variant 'missing'");
    });

    it("rejects requests without a target ID or version", () => {
        const files = extensionTestFiles();
        const target = extensionTestTarget();
        target.id = "";
        chai.expect(() => createExtensionRequest(files, target, undefined))
            .throws("A target ID and version are required");
        target.id = "extension-test";
        target.versions.target = "";
        chai.expect(() => createExtensionRequest(files, target, undefined))
            .throws("A target ID and version are required");
        target.versions = undefined;
        chai.expect(() => createExtensionRequest(files, target, undefined))
            .throws("A target ID and version are required");
    });

    it("reports missing variants and missing native source files", () => {
        const files = extensionTestFiles();
        const target = extensionTestTarget();
        chai.expect(() => pxt.cpp.getExtensionInfo(createExtensionInput(files, target, undefined, "missing"), target, "missing", host)).throws("Variant 'missing'");
        delete files["main.cpp"];
        chai.expect(() => pxt.cpp.getExtensionInfo(createExtensionInput(files, target), target, undefined, host)).throws("C++ file main.cpp is missing");
    });
});

describe("package extension info integration", () => {
    function loadPackage(files: pxt.Map<string>, rootBundleId?: string): pxt.MainPackage {
        const host: pxt.Host = {
            getBundledPackageId: pkg => pkg.level == 0 ? rootBundleId : undefined,
            readFile: (pkg, name) => files[(pkg.id == "this" ? "" : "pxt_modules/" + pkg.id + "/") + name],
            writeFile: (pkg, name, content) => { files[name] = content; },
            downloadPackageAsync: async () => { throw new Error("Unexpected package download"); },
            getHexInfoAsync: async () => { throw new Error("Unexpected native compilation"); },
            cacheStoreAsync: async () => {},
            cacheGetAsync: async () => undefined
        };
        const pkg = new pxt.MainPackage(host);
        pkg.isLoaded = true;
        pkg.loadConfig(true);
        return pkg;
    }

    it("allows missing generated declarations only while seeding a target bundle", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        try {
            pxt.appTargetVariant = undefined;
            pxt.setAppTarget(extensionTestTarget());
            const files: pxt.Map<string> = {
                "pxt.json": JSON.stringify({
                    name: "library", files: ["Makefile", "shims.d.ts", "enums.d.ts", "dal.d.ts"], dependencies: {}
                }),
                "Makefile": "# make"
            };
            const pkg = loadPackage(files);
            const seed = await pkg.filesToBePublishedAsync(true, false, true, true);
            chai.expect(seed["Makefile"]).equals("# make");
            chai.expect(seed["shims.d.ts"]).equals(undefined);
            chai.expect(seed["enums.d.ts"]).equals(undefined);
            chai.expect(seed["dal.d.ts"]).equals(undefined);
            const expectMissing = async (allowMissingGeneratedFiles: boolean, filename: string): Promise<void> => {
                let error: Error;
                try {
                    await pkg.filesToBePublishedAsync(true, false, true, allowMissingGeneratedFiles);
                } catch (e) {
                    error = e;
                }
                chai.expect(error && error.message).equals("referenced file missing: " + filename);
            };
            await expectMissing(false, "shims.d.ts");
            files["shims.d.ts"] = "// generated";
            files["enums.d.ts"] = "// generated";
            await expectMissing(false, "dal.d.ts");
            delete files["Makefile"];
            await expectMissing(true, "Makefile");
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("retains available optional build files without requiring unselected missing files", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        try {
            pxt.appTargetVariant = undefined;
            pxt.setAppTarget(extensionTestTarget());
            for (const testOnly of [false, true]) {
                const files: pxt.Map<string> = {
                    "pxt.json": JSON.stringify({
                        name: "library", dependencies: {}, files: testOnly ? [] : ["optional.mk"],
                        testFiles: testOnly ? ["optional.mk"] : [],
                        fileDependencies: testOnly ? {} : { "optional.mk": "feature" }
                    })
                };
                const pkg = loadPackage(files);
                pkg.ignoreTests = true;
                chai.expect((await pkg.filesToBePublishedAsync(true, false, true))["optional.mk"]).equals(undefined);
                files["optional.mk"] = "# available";
                chai.expect((await pkg.filesToBePublishedAsync(true, false, true))["optional.mk"]).equals("# available");
                delete files["optional.mk"];
                pkg.ignoreTests = false;
                delete pkg.config.fileDependencies["optional.mk"];
                let error: Error;
                try {
                    await pkg.filesToBePublishedAsync(true, false, true);
                } catch (e) {
                    error = e;
                }
                chai.expect(error?.message).equals("referenced file missing: optional.mk");
            }
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("carries explicit root bundle identity through native compile requests", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        try {
            pxt.appTargetVariant = undefined;
            const target = extensionTestTarget();
            target.compile.switches.profile = true;
            const files: pxt.Map<string> = {
                "pxt.json": JSON.stringify({
                    name: "hw", binaryonly: true, files: ["source.c", "native.h", "Makefile", "board.mk", "conditional.mk", "missing.mk"],
                    dependencies: {}, fileDependencies: { "conditional.mk": "feature" }
                }),
                "source.c": "// root source",
                "native.h": "// root header",
                "Makefile": "# request copy",
                "board.mk": "# request copy",
                "conditional.mk": "# request copy",
                "missing.mk": "# request copy"
            };
            for (const id of ["hw---first", "hw---second"]) {
                target.bundledpkgs[id] = {
                    "pxt.json": files["pxt.json"], "Makefile": "# make " + id, "board.mk": "# fragment " + id,
                    "conditional.mk": "# conditional " + id
                };
            }
            pxt.setAppTarget(target);
            const backendTarget: pxt.TargetBundle = pxt.Util.clone(target);
            backendTarget.compile.switches.profile = false;
            for (const rootBundleId of [undefined, "hw---first", "hw---second"]) {
                const pkg = loadPackage(files, rootBundleId);
                let submitted: pxtc.ExtensionInfo;
                pkg.host().getHexInfoAsync = async (info, owner) => {
                    chai.expect(owner).equals(pkg);
                    submitted = info;
                    return undefined;
                };
                const options = await pkg.getCompileOptionsAsync({
                    ...pkg.getTargetOptions(), isNative: true, keepCppFiles: true
                });
                const encoded = Buffer.from(submitted.projectCompileData, "base64");
                const request = JSON.parse(encoded.toString("utf8")) as ExtensionInfoRequest;
                chai.expect(request.packages[request.rootId].bundleId).equals(rootBundleId);
                chai.expect(request.compileSwitches.profile).equals(true);
                chai.expect(request.packages[request.rootId].config).not.have.property("rootBundleId");
                chai.expect(submitted.projectCompileSha).equals(crypto.createHash("sha256").update(encoded).digest("hex"));
                const result = pxt.cpp.getExtensionInfo(
                    request, backendTarget, request.variant, {
                        cache: {}, logger: { debug: () => {}, log: () => {} },
                        perf: { measureStart: () => {}, measureEnd: () => {} }
                    }, request.compileSwitches
                );
                chai.expect(result.compileData).equals(options.extinfo.compileData);
                chai.expect(result.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_PROFILE 1");
                chai.expect(result.generatedFiles["/Makefile"]).equals(rootBundleId ? "# make " + rootBundleId : undefined);
                chai.expect(result.generatedFiles["/board.mk"]).equals(rootBundleId ? "# fragment " + rootBundleId : undefined);
                chai.expect(result.generatedFiles["/conditional.mk"]).equals(undefined);
                chai.expect(result.generatedFiles["/missing.mk"]).equals(undefined);
                chai.expect(Buffer.from(result.compileData, "base64").toString()).not.contains("request copy");
                chai.expect(result.extensionFiles["/pxtapp/" + (rootBundleId ? "hw" : "this") + "/source.c"])
                    .equals(files["source.c"]);
            }
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("packages conditional build files for selection by later projects", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        try {
            pxt.appTargetVariant = undefined;
            const target = extensionTestTarget();
            pxt.setAppTarget(target);
            const bundledFiles = {
                "pxt.json": JSON.stringify({
                    name: "core", files: ["core.c", "Makefile", "feature.mk"], dependencies: {},
                    fileDependencies: { "feature.mk": "feature" }
                }),
                "core.c": "// core",
                "Makefile": "# make",
                "feature.mk": "# conditional fragment"
            };
            const core = loadPackage(bundledFiles);
            chai.expect((await core.filesToBePublishedAsync(true))["feature.mk"]).equals(undefined);
            target.bundledpkgs.core = await core.filesToBePublishedAsync(true, false, true);
            chai.expect(target.bundledpkgs.core["feature.mk"]).equals("# conditional fragment");
            pxt.setAppTarget(target);
            const files: pxt.Map<string> = {
                "pxt.json": JSON.stringify({ name: "project", files: [], dependencies: { core: "*", feature: "*" } }),
                "pxt_modules/feature/pxt.json": JSON.stringify({ name: "feature", files: [], dependencies: {} })
            };
            for (const filename of Object.keys(target.bundledpkgs.core))
                files["pxt_modules/core/" + filename] = target.bundledpkgs.core[filename];
            const project = loadPackage(files);
            for (const id of ["core", "feature"]) {
                const dep = new pxt.Package(id, "*", project, project, id);
                dep.config = JSON.parse(files["pxt_modules/" + id + "/pxt.json"]);
                dep.isLoaded = true;
                project.deps[id] = dep;
            }
            const options = await project.getCompileOptionsAsync({
                ...project.getTargetOptions(), isNative: false, keepCppFiles: true
            });
            chai.expect(options.extinfo.generatedFiles["/feature.mk"]).equals("# conditional fragment");
            chai.expect(options.extinfo.generatedFiles["/Makefile"]).equals("# make");
            const request = createExtensionRequest(files, target, undefined);
            const result = pxt.cpp.getExtensionInfo(request, target, undefined, {
                cache: {}, logger: { debug: () => {}, log: () => {} },
                perf: { measureStart: () => {}, measureEnd: () => {} }
            });
            chai.expect(result.compileData).equals(options.extinfo.compileData);
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("compiles native source for simulator projects independently of their display names", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        try {
            pxt.appTargetVariant = undefined;
            const target = extensionTestTarget();
            target.bundledpkgs.core = {
                "pxt.json": JSON.stringify({ name: "core", files: ["Makefile"], dependencies: {} }),
                "Makefile": "# make"
            };
            pxt.setAppTarget(target);
            const files: pxt.Map<string> = {
                "pxt.json": JSON.stringify({
                    name: "My project", files: ["source.cpp", "header.h"], dependencies: { core: "*" }
                }),
                "source.cpp": "// source",
                "header.h": "// header",
                "pxt_modules/core/pxt.json": target.bundledpkgs.core["pxt.json"]
            };
            const project = loadPackage(files);
            const core = new pxt.Package("core", "*", project, project, "core");
            core.config = JSON.parse(files["pxt_modules/core/pxt.json"]);
            core.isLoaded = true;
            project.deps.core = core;
            const options = await project.getCompileOptionsAsync({
                ...project.getTargetOptions(), isNative: false, keepCppFiles: true
            });
            chai.expect(options.name).equals("My project");
            chai.expect(options.extinfo.generatedFiles["/Makefile.inc"]).contains("pxtapp/this/source.cpp");
            chai.expect(options.extinfo.generatedFiles["/pxtapp/pointers.cpp"]).contains('#include "this/header.h"');
        } finally {
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });

    it("compiles all variants without switching or mutating the active target", async () => {
        const previousTarget = pxt.appTarget;
        const previousVariant = pxt.appTargetVariant;
        const setVariant = pxt.setAppTargetVariant;
        const target = extensionTestTarget();
        const first = extensionTestTarget();
        first.compileService = { serviceId: "codal", gittag: "v1", buildEngine: "codal" };
        const second = extensionTestTarget();
        second.compile.switches.profile = true;
        target.variants = { first, second };
        target.multiVariants = ["first", "second"];
        target.alwaysMultiVariant = true;
        const files = extensionTestFiles();
        const config = JSON.parse(files["pxt.json"]) as pxt.PackageConfig;
        config.dependencies.hw = "*";
        files["pxt.json"] = JSON.stringify(config);
        files["pxt_modules/hw---stm32f401/pxt.json"] = JSON.stringify({
            name: "hw", files: ["hw.cpp"], dependencies: {}
        });
        files["pxt_modules/hw---stm32f401/hw.cpp"] = "// hardware";
        const host: pxt.Host = {
            readFile: (pkg, name) => files[(pkg.id == "this" ? "" : "pxt_modules/" + pkg.id + "/") + name],
            writeFile: (pkg, name, content) => { files[name] = content; },
            downloadPackageAsync: async () => { throw new Error("Unexpected package download"); },
            getHexInfoAsync: async () => { throw new Error("Unexpected native compilation"); },
            cacheStoreAsync: async () => {},
            cacheGetAsync: async () => undefined
        };
        try {
            pxt.appTargetVariant = undefined;
            pxt.setAppTarget(target);
            const activeTarget = pxt.appTarget;
            const snapshot = JSON.stringify(activeTarget);
            pxt.setAppTargetVariant = () => { throw new Error("Unexpected target switching"); };
            const pkg = new pxt.MainPackage(host);
            pkg.isLoaded = true;
            pkg.loadConfig(true);
            const hardware = new pxt.Package("hw---stm32f401", "*", pkg, pkg, "hw---stm32f401");
            hardware.config = JSON.parse(files["pxt_modules/hw---stm32f401/pxt.json"]);
            hardware.isLoaded = true;
            pkg.deps.hw = pkg.deps[hardware.id] = hardware;
            const options = await pkg.getCompileOptionsAsync({
                ...pkg.getTargetOptions(),
                keepCppFiles: true
            });
            chai.expect(options.extinfo.appVariant).equals("first");
            chai.expect(options.extinfo.codal).not.equals(undefined);
            chai.expect(options.otherMultiVariants.length).equals(1);
            const other = options.otherMultiVariants[0];
            chai.expect(other.extinfo.appVariant).equals("second");
            chai.expect(other.extinfo.extensionFiles["/pxtapp/hw/hw.cpp"]).equals("// hardware");
            chai.expect(other.extinfo.generatedFiles["/pxtapp/pxtconfig.h"]).contains("#define PXT_PROFILE 1");
            chai.expect(other.target.switches.profile).equals(true);
            chai.expect(pxt.appTarget).equals(activeTarget);
            chai.expect(JSON.stringify(pxt.appTarget)).equals(snapshot);
            chai.expect(pxt.appTargetVariant).equals(undefined);
        } finally {
            pxt.setAppTargetVariant = setVariant;
            if (previousTarget) pxt.setAppTarget(previousTarget);
            else pxt.appTarget = previousTarget;
            pxt.appTargetVariant = previousVariant;
        }
    });
});

const fixturesDir = path.resolve("tests", "cli-test", "localrepos");
const monoDir = path.join(fixturesDir, "mono");

class CapturingLogger extends pxt.ConsoleLogger {
    errors: string[] = [];

    error(...args: any[]) {
        this.errors.push(args.join(" "));
    }
}

function expectStatus(f: () => any, statusCode: number, messagePart: string) {
    let err: any;
    try {
        f();
    } catch (e) {
        err = e;
    }
    chai.expect(err, "expected an error").to.exist;
    chai.expect(err.statusCode).equals(statusCode);
    chai.expect(err.message).contains(messagePart);
}

function expectUserError(f: () => any) {
    let err: any;
    try {
        f();
    } catch (e) {
        err = e;
    }
    chai.expect(err, "expected an error").to.exist;
    chai.expect(err.isUserError).equals(true);
}

describe("GitHub origin URLs", () => {
    const configKeys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
    let previousConfig: Record<string, string | undefined>;

    beforeEach(() => {
        previousConfig = {};
        for (const key of configKeys) previousConfig[key] = process.env[key];
        process.env.GIT_CONFIG_COUNT = "1";
        process.env.GIT_CONFIG_KEY_0 = "remote.origin.url";
    });

    afterEach(() => {
        for (const key of configKeys) {
            if (previousConfig[key] === undefined) delete process.env[key];
            else process.env[key] = previousConfig[key];
        }
    });

    for (const remote of [
        "https://github.com/microsoft/pxt-maker",
        "https://github.com/microsoft/pxt-maker/",
        "https://github.com/microsoft/pxt-maker///",
        "https://github.com/microsoft/pxt-maker.git",
        "https://github.com/microsoft/pxt-maker.git/",
        "git@github.com:microsoft/pxt-maker.git",
        "git@github.com:microsoft/pxt-maker.git/",
        "ssh://git@github.com/microsoft/pxt-maker.git",
        "ssh://git@github.com/microsoft/pxt-maker.git/"
    ]) {
        it(`parses ${remote}`, async () => {
            process.env.GIT_CONFIG_VALUE_0 = remote;
            chai.expect(await nodeutil.getGitHubOwnerAndRepoAsync()).deep.equals({
                owner: "microsoft",
                repo: "pxt-maker"
            });
        });
    }
});

describe("local repos config", () => {
    it("reads pxtlocal.json, resolving directories against the target directory", () => {
        const repos = localrepos.loadLocalRepos(path.join(fixturesDir, "target"), [], "/");
        chai.expect(repos).deep.equals({ "owner/mono": monoDir });
    });

    it("returns no repositories without pxtlocal.json or flags", () => {
        chai.expect(localrepos.loadLocalRepos(monoDir, [], "/")).deep.equals({});
    });

    it("applies --local-repo values over pxtlocal.json, resolving directories against the working directory", () => {
        const repos = localrepos.loadLocalRepos(path.join(fixturesDir, "target"), [
            "owner/mono=ext",
            "Other/Repo=" + monoDir
        ], monoDir);
        chai.expect(repos).deep.equals({
            "owner/mono": path.join(monoDir, "ext"),
            "other/repo": monoDir
        });
    });

    it("rejects entries that are not owner/repo", () => {
        expectUserError(() => localrepos.loadLocalRepos(monoDir, ["owner/mono/ext=" + monoDir], "/"));
        expectUserError(() => localrepos.loadLocalRepos(monoDir, ["owner/mono#v1.0.0=" + monoDir], "/"));
        expectUserError(() => localrepos.loadLocalRepos(monoDir, ["owner=" + monoDir], "/"));
        expectUserError(() => localrepos.loadLocalRepos(monoDir, [monoDir], "/"));
    });

    it("rejects directories that do not exist", () => {
        expectUserError(() => localrepos.loadLocalRepos(monoDir, ["owner/mono=missing"], monoDir));
    });

    it("rejects a pxtlocal.json that is not JSON", () => {
        expectUserError(() => localrepos.loadLocalRepos(path.join(fixturesDir, "badjson"), [], "/"));
    });
});

describe("local repos requests", () => {
    const repos = { "owner/mono": monoDir };
    let logger: CapturingLogger;

    beforeEach(() => {
        logger = new CapturingLogger();
        pxt.setLogger(logger);
    });

    afterEach(() => {
        pxt.setLogger(new pxt.ConsoleLogger());
    });

    it("answers repository metadata", () => {
        chai.expect(localrepos.resolveLocalRepoRequest(repos, "owner/mono")).deep.equals({
            name: "mono",
            description: "Monorepo root"
        });
    });

    it("answers an empty refs listing", () => {
        chai.expect(localrepos.resolveLocalRepoRequest(repos, "owner/mono/refs")).deep.equals({ refs: {} });
    });

    it("answers the files of a nested package", () => {
        const files = localrepos.resolveLocalRepoRequest(repos, "owner/mono/ext/text") as pxt.Map<string>;
        chai.expect(Object.keys(files).sort()).deep.equals(["main.ts", "pxt.json", "test.ts"]);
        chai.expect(files["main.ts"]).contains("export const answer = 42;");
        chai.expect(JSON.parse(files["pxt.json"]).name).equals("ext");
    });

    it("answers the files of the root package", () => {
        const files = localrepos.resolveLocalRepoRequest(repos, "owner/mono/text") as pxt.Map<string>;
        chai.expect(Object.keys(files)).deep.equals(["pxt.json"]);
    });

    it("matches repositories case-insensitively", () => {
        const files = localrepos.resolveLocalRepoRequest(repos, "Owner/Mono/ext/text") as pxt.Map<string>;
        chai.expect(JSON.parse(files["pxt.json"]).name).equals("ext");
    });

    it("declines repositories that are not aliased, and logs it", () => {
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/other/text"), 404, "owner/other");
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner"), 404, "owner");
        chai.expect(logger.errors.length).equals(2);
        chai.expect(logger.errors[0]).contains("owner/other/text");
    });

    it("fails with the missing path when an aliased repository has no package there, and logs it", () => {
        const missing = path.join(monoDir, "nothere", "pxt.json");
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/mono/nothere/text"), 404, missing);
        chai.expect(logger.errors.length).equals(1);
        chai.expect(logger.errors[0]).contains(missing);
    });

    it("fails with the missing path when the request path runs through a file", () => {
        const missing = path.join(monoDir, "ext", "main.ts", "pxt.json");
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/mono/ext/main.ts/text"), 404, missing);
    });

    it("rejects a request path that leads outside the repository, without reading there", () => {
        const extRepos = { "owner/ext": path.join(monoDir, "ext") };
        const outside = path.join(monoDir, "pxt.json");
        let err: any;
        try {
            localrepos.resolveLocalRepoRequest(extRepos, "owner/ext/../text");
        } catch (e) {
            err = e;
        }
        chai.expect(err, "expected an error").to.exist;
        chai.expect(err.statusCode).equals(400);
        chai.expect(err.message).contains("owner/ext/..");
        chai.expect(err.message).not.contains(outside);
        chai.expect(logger.errors).deep.equals([err.message]);
    });

    it("rejects a package that lists a file outside its directory", () => {
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/mono/escaping/text"), 400, "../ext/main.ts");
        chai.expect(logger.errors.length).equals(1);
        chai.expect(logger.errors[0]).contains(path.join(monoDir, "escaping", "pxt.json"));
    });

    it("fails with the missing file when a package lists a file that does not exist", () => {
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/mono/incomplete/text"), 404,
            path.join(monoDir, "incomplete", "missing.ts"));
    });

    it("fails when a package's pxt.json is not valid", () => {
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/mono/invalid/text"), 400,
            path.join(monoDir, "invalid", "pxt.json"));
    });

    it("rejects unknown requests, and logs it", () => {
        expectStatus(() => localrepos.resolveLocalRepoRequest(repos, "owner/mono/ext"), 400, "owner/mono/ext");
        chai.expect(logger.errors.length).equals(1);
        chai.expect(logger.errors[0]).contains("owner/mono/ext");
    });
});
