/// <reference path="..\..\localtypings\pxtblockly.d.ts" />
/// <reference path="..\..\built\pxtcompiler.d.ts" />

import * as Blockly from "blockly";
import * as pxtblockly from "../../pxtblocks";
import { DuplicateOnDragConnectionChecker, shouldDuplicateOnDrag } from "../../pxtblocks/plugins/duplicateOnDrag";
import { ListCreateBlock } from "../../pxtblocks/plugins/arrays/createList";
import { ArgumentReporterBlock } from "../../pxtblocks/plugins/functions/blocks/argumentReporterBlocks";

import "./commentparsing.spec";
import "./fieldUserEnum.spec";
import "./localization.spec";
import "./workspaceResize.spec";
import "./blockInjection.spec";
import "./tutorialToolbox.spec";
import "./gridpicker.spec";

const WEB_PREFIX = "http://localhost:9876";

// Blockly crashes if this isn't defined
(Blockly as any).Msg.DELETE_VARIABLE = "Delete the '%1' variable";

// Just needs to exist
pxt.setAppTarget({
    id: "core",
    name: "Microsoft MakeCode",
    title: "Microsoft MakeCode",
    versions: undefined,
    description: "A toolkit to build JavaScript Blocks editors.",
    bundleddirs: [],
    compile: {
        isNative: false,
        hasHex: false,
        jsRefCounting: true,
        switches: {}
    },
    bundledpkgs: {},
    appTheme: {},
    tsprj: undefined,
    runtime: {
        pauseUntilBlock: { category: "Loops", color: "0x0000ff" }
    },
    blocksprj: undefined,
    corepkg: undefined
});

// Webworker needs this config to run
pxt.webConfig = {
    relprefix: undefined,
    verprefix: undefined,
    workerjs: WEB_PREFIX + "/blb/worker.js",
    monacoworkerjs: undefined,
    gifworkerjs: undefined,
    serviceworkerjs: undefined,
    typeScriptWorkerJs: undefined,
    pxtVersion: undefined,
    pxtRelId: undefined,
    pxtCdnUrl: undefined,
    commitCdnUrl: undefined,
    blobCdnUrl: undefined,
    cdnUrl: undefined,
    targetVersion: undefined,
    targetRelId: undefined,
    targetUrl: undefined,
    targetId: undefined,
    simUrl: undefined,
    simserviceworkerUrl: undefined,
    simworkerconfigUrl: undefined,
    partsUrl: undefined,
    runUrl: undefined,
    docsUrl: undefined,
    isStatic: undefined,
};

class BlocklyCompilerTestHost implements pxt.Host {
    static cachedFiles: pxt.Map<string> = {};

    static createTestHostAsync() {
        if (!BlocklyCompilerTestHost.cachedFiles["pxt-core.d.ts"]) {
            return ts.pxtc.Util.httpGetTextAsync(WEB_PREFIX + "/common/pxt-core.d.ts")
                .then(res => {
                    BlocklyCompilerTestHost.cachedFiles["pxt-core.d.ts"] = res;
                    return ts.pxtc.Util.httpGetTextAsync(WEB_PREFIX + "/common/pxt-helpers.ts")
                })
                .then(res => {
                    BlocklyCompilerTestHost.cachedFiles["pxt-helpers.ts"] = res;
                    return pxt.Util.httpGetTextAsync(WEB_PREFIX + '/test-library/pxt.json')
                })
                .then(res => {
                    BlocklyCompilerTestHost.cachedFiles[`test-library/pxt.json`] = res;
                    let json: pxt.PackageConfig;

                    try {
                        json = JSON.parse(res);
                    }
                    catch (e) { }

                    if (json && json.files && json.files.length) {
                        return Promise.all(json.files.map(f => {
                            return pxt.Util.httpGetTextAsync(WEB_PREFIX + '/test-library/' + f)
                                .then(txt => {
                                    BlocklyCompilerTestHost.cachedFiles[`test-library/${f}`] = txt;
                                });
                        }))
                            .then(() => { });
                    }

                    return Promise.resolve()
                })
                .then(() => {
                    return new BlocklyCompilerTestHost();
                })
        }

        return Promise.resolve(new BlocklyCompilerTestHost())
    }

    constructor() {
    }

    readFile(module: pxt.Package, filename: string): string {
        if (module.id == "this") {
            if (filename == "pxt.json") {
                return JSON.stringify({
                    "name": "blocklycompilertest",
                    "dependencies": {
                        "testlib": "file:."
                    },
                    "description": "",
                    "files": [
                        pxt.MAIN_BLOCKS,
                        pxt.MAIN_TS,
                        "pxt-core.d.ts",
                        "pxt-helpers.ts"
                    ]
                });
            }
            else if (filename == pxt.MAIN_BLOCKS) {
                return "";
            }
            else if (filename == "pxt-core.d.ts" || filename == "pxt-helpers.ts") {
                return BlocklyCompilerTestHost.cachedFiles[filename];
            }
        } else if (pxt.appTarget && pxt.appTarget.bundledpkgs[module.id] && filename === pxt.CONFIG_NAME) {
            return pxt.appTarget.bundledpkgs[module.id][pxt.CONFIG_NAME];
        }

        if (module.id == "testlib") {
            const split = filename.split(/[/\\]/);
            filename = "test-library/" + split[split.length - 1];
            return BlocklyCompilerTestHost.cachedFiles[filename];
        }

        return "";
    }

    writeFile(module: pxt.Package, filename: string, contents: string): void {
        if (filename == pxt.CONFIG_NAME)
            return; // ignore config writes
        throw ts.pxtc.Util.oops("trying to write " + module + " / " + filename)
    }

    getHexInfoAsync(extInfo: pxtc.ExtensionInfo): Promise<pxtc.HexInfo> {
        return pxt.hexloader.getHexInfoAsync(this, extInfo)
    }

    cacheStoreAsync(id: string, val: string): Promise<void> {
        return Promise.resolve()
    }

    cacheGetAsync(id: string): Promise<string> {
        return Promise.resolve(null as string)
    }

    downloadPackageAsync(pkg: pxt.Package) {
        return Promise.resolve();
    }
}

// @ts-ignore
function fail(msg: string): never {
    chai.assert(false, msg);
}

let cachedBlocksInfo: pxtc.BlocksInfo;

function getBlocksInfoAsync(): Promise<pxtc.BlocksInfo> {
    if (cachedBlocksInfo) {
        return Promise.resolve(cachedBlocksInfo);
    }

    return BlocklyCompilerTestHost.createTestHostAsync()
        .then(host => {
            const pkg = new pxt.MainPackage(host);
            return pkg.getCompileOptionsAsync();
        }, err => fail('Unable to create test host'))
        .then(opts => {
            opts.ast = true
            let resp = pxtc.compile(opts)
            if (resp.diagnostics && resp.diagnostics.length > 0)
                resp.diagnostics.forEach(diag => console.error(diag.messageText));
            if (!resp.success)
                return Promise.reject("Could not compile");

            // decompile to blocks
            let apis = pxtc.getApiInfo(resp.ast, opts.jres);
            let blocksInfo = pxtc.getBlocksInfo(apis);
            pxtblockly.initializeAndInject(blocksInfo);

            cachedBlocksInfo = blocksInfo;

            return cachedBlocksInfo;
        }, err => fail('Could not get compile options'))
}

async function decompilePickerSource(source: string) {
    await getBlocksInfoAsync();
    const host = await BlocklyCompilerTestHost.createTestHostAsync();
    const readFile = host.readFile.bind(host);
    host.readFile = (pkg, name) => pkg.id === "this" && name === pxt.MAIN_TS ? source : readFile(pkg, name);
    const options = await new pxt.MainPackage(host).getCompileOptionsAsync();
    options.ast = true;
    const compiled = pxtc.compile(options);
    chai.assert.isTrue(compiled.success, JSON.stringify(compiled.diagnostics));
    const info = pxtc.getBlocksInfo(pxtc.getApiInfo(compiled.ast, options.jres));
    const result = pxtc.decompile(compiled.ast, options, pxt.MAIN_TS, true);
    return { program: compiled.ast, info, result };
}

async function roundTripPickerSource(source: string): Promise<string> {
    const { info, result } = await decompilePickerSource(source);
    chai.assert.isTrue(result.success, JSON.stringify(result.diagnostics));
    const workspace = new Blockly.Workspace();
    try {
        pxtblockly.domToWorkspaceNoEvents(Blockly.utils.xml.textToDom(result.outfiles[pxt.MAIN_BLOCKS]), workspace);
        return (await pxtblockly.compileAsync(workspace, info)).source;
    } finally {
        workspace.dispose();
    }
}

function sourceCalls(source: string): string[][] {
    const file = ts.createSourceFile("calls.ts", source, ts.ScriptTarget.Latest, true);
    const reference = (expression: ts.Expression): string => {
        if (ts.isParenthesizedExpression(expression)) return reference(expression.expression);
        if (ts.isIdentifier(expression)) return expression.text;
        if (ts.isPropertyAccessExpression(expression)) return reference(expression.expression) + "." + expression.name.text;
        throw new Error("Expected a selected API value");
    };
    return file.statements.filter(ts.isExpressionStatement).map(statement => {
        const expression = statement.expression;
        if (!ts.isCallExpression(expression)) throw new Error("Expected an API call");
        return [reference(expression.expression), ...expression.arguments.map(reference)];
    });
}

async function blockTestAsync(name: string, verify?: (result: pxtblockly.BlockCompilationResult) => Promise<void>) {
    let blocksFile: string;
    let tsFile: string;
    const blocklyOptions: Blockly.BlocklyOptions = {
        sounds: true,
        trashcan: false,
        collapse: true,
        comments: true,
        disable: false,
        readOnly: false,
        plugins: {
            // 'blockDragger': pxtblockly.BlockDragger,
            'connectionChecker': DuplicateOnDragConnectionChecker,
            'flyoutsVerticalToolbox': pxtblockly.CachingFlyout
        },
        move: {
            scrollbars: true,
            wheel: true
        },
        zoom: {
            controls: false,
            maxScale: 2.5,
            minScale: .2,
            scaleSpeed: 1.5,
            startScale: pxt.BrowserUtils.isMobile() ? 0.7 : 0.9,
            pinch: true
        },
        rtl: pxt.Util.isUserLanguageRtl()
    };

    try {
        blocksFile = await pxt.Util.httpGetTextAsync(WEB_PREFIX + '/tests/' + name + '.blocks');
    }
    catch (err) {
        fail(`Unable to get ${name}.blocks: ` + JSON.stringify(err))
    }

    try {
        tsFile = await pxt.Util.httpGetTextAsync(WEB_PREFIX + '/baselines/' + name + '.ts');
    }
    catch (err) {
        fail(`Unable to get ${name}.ts: ` + JSON.stringify(err));
    }

    let blocksInfo: pxtc.BlocksInfo;
    try {
        blocksInfo = await getBlocksInfoAsync();
    }
    catch (err) {
        fail(`Unable to get block info: ` + JSON.stringify(err));
    }

    let res: pxtblockly.BlockCompilationResult;
    try {
        const workspace = new Blockly.Workspace();
        const xml = Blockly.utils.xml.textToDom(blocksFile);
        pxtblockly.domToWorkspaceNoEvents(xml, workspace);
        res = await pxtblockly.compileAsync(workspace, blocksInfo)
    }
    catch (err) {
        fail('Compiling blocks failed with error: ' + err)
    }

    chai.expect(res).to.not.be.undefined;

    const compiledTs = res.source.trim().replace(/\s+/g, " ");
    const baselineTs = tsFile.trim().replace(/\s+/g, " ");

    if (compiledTs !== baselineTs) {
        console.log(compiledTs);
    }

    chai.expect(compiledTs).to.equal(baselineTs, "Compiled result did not match baseline: " + name + " " + res.source);
    if (verify) await verify(res);
}

describe("blockly compiler", function () {
    this.timeout(5000);

    describe("compiling lists", () => {
        it("should handle unambiguously typed list generics", (done: () => void) => {
            blockTestAsync("lists_generics1").then(done, done);
        });

        it("should handle generic types of lists with empty inputs", (done: () => void) => {
            blockTestAsync("lists_generics2").then(done, done);
        });

        it("should handle generic list return types in uninitialized lists", (done: () => void) => {
            blockTestAsync("lists_generics3").then(done, done);
        });

        it("should handle generic list return types from non-builtin blocks", (done: () => void) => {
            blockTestAsync("lists_generics4").then(done, done);
        });

        it("should handle generic lists types that reference each other", (done: () => void) => {
            blockTestAsync("lists_generics5").then(done, done);
        });

        it("should handle empty inputs in list blocks by placing literals", (done: () => void) => {
            blockTestAsync("lists_empty_inputs2").then(done, done);
        });

        it("should properly place semicolons when necessary", (done: () => void) => {
            blockTestAsync("lists_semicolons").then(done, done);
        });

        it("should properly handle type declaration for double arrays", (done: () => void) => {
            blockTestAsync("lists_double_arrays").then(done, done);
        });

        it("should not place semicolons in expressions", (done: () => void) => {
            blockTestAsync("lists_semicolons2").then(done, done);
        });

        it("should not infinitely recurse if both parent and child types are not concrete", (done: () => void) => {
            blockTestAsync("lists_infinite").then(done, done);
        });

        it("should not infinitely recurse for unininitialized arrays used in a for of loop", (done: () => void) => {
            blockTestAsync("lists_infinite2").then(done, done);
        });

        it("should not declare lists as strings when using the length block", (done: () => void) => {
            blockTestAsync("lists_length_with_for_of").then(done, done);
        });

        it("should not declare strings as stris when using for each string block", (done: () => void) => {
            blockTestAsync("for_each_string").then(done, done);
        });

        it("should handle empty array blocks", (done: () => void) => {
            blockTestAsync("lists_empty_arrays").then(done, done);
        });

        it("should handle functions with list return types", (done: () => void) => {
            blockTestAsync("array_return_type").then(done, done);
        });

        it("should correctly infer types for arrays initialized to empty", (done: () => void) => {
            blockTestAsync("empty_array_inference").then(done, done);
        });

        it("should give variables that are only assigned the empty array a type of number[]", (done: () => void) => {
            blockTestAsync("just_empty_array").then(done, done);
        });

        it("should compile aliases for pop, shift, unshift, and removeAt", (done: () => void) => {
            blockTestAsync("array_aliases").then(done, done);
        });
    });

    describe("adding list inputs", () => {
        let workspace: Blockly.Workspace;

        before(async () => {
            await getBlocksInfoAsync();
        });

        beforeEach(() => {
            workspace = new Blockly.Workspace();
        });

        afterEach(() => {
            workspace.dispose();
        });

        const reporterTypes = [
            "argument_reporter_boolean",
            "argument_reporter_number",
            "argument_reporter_string",
            "argument_reporter_array",
            "argument_reporter_custom"
        ];

        for (const type of reporterTypes) {
            for (const hasShadow of [false, true]) {
                it(`should preserve ${type} with${hasShadow ? "" : "out"} a shadow`, () => {
                    const list = Blockly.Xml.domToBlock(Blockly.utils.xml.textToDom(`
                        <block type="lists_create_with">
                            <mutation items="1"/>
                            <value name="ADD0">
                                ${hasShadow ? '<shadow type="math_number"/>' : ""}
                                <block type="${type}">
                                    <mutation typename="Sprite" localizationname="parameter"/>
                                </block>
                            </value>
                        </block>
                    `), workspace) as ListCreateBlock;
                    const original = list.getInputTargetBlock("ADD0") as ArgumentReporterBlock;
                    const name = "my parameter <&> 名前";
                    original.setFieldValue(name, "VALUE");

                    for (let i = 1; i <= 2; i++) {
                        list.addItem_();
                        const copy = list.getInputTargetBlock("ADD" + i) as ArgumentReporterBlock;
                        chai.expect(copy.type).to.equal(type);
                        chai.expect(copy.id).to.not.equal(original.id);
                        chai.expect(copy.getFieldValue("VALUE")).to.equal(name);
                        chai.expect(copy.outputConnection.getCheck()).to.deep.equal(original.outputConnection.getCheck());
                        chai.expect(Blockly.Xml.domToText(copy.mutationToDom()))
                            .to.equal(Blockly.Xml.domToText(original.mutationToDom()));
                        chai.expect(list.getInput("ADD" + i).connection.getShadowDom()?.getAttribute("type"))
                            .to.equal(hasShadow ? "math_number" : undefined);
                    }
                    chai.expect(list.getInputTargetBlock("ADD0")).to.equal(original);
                    chai.expect(original.getFieldValue("VALUE")).to.equal(name);
                });
            }
        }

        for (const { type, field, value, defaultValue } of [
            { type: "math_number", field: "NUM", value: "42", defaultValue: 0 },
            { type: "text", field: "TEXT", value: "hello", defaultValue: "" }
        ]) {
            it(`should keep default values for ${type} shadows`, () => {
                const list = Blockly.Xml.domToBlock(Blockly.utils.xml.textToDom(`
                    <block type="lists_create_with">
                        <mutation items="1"/>
                        <value name="ADD0">
                            <shadow type="${type}"><field name="${field}">${value}</field></shadow>
                        </value>
                    </block>
                `), workspace) as ListCreateBlock;
                list.addItem_();
                const copy = list.getInputTargetBlock("ADD1");
                chai.expect(copy.type).to.equal(type);
                chai.expect(copy.isShadow()).to.equal(true);
                chai.expect(copy.getFieldValue(field)).to.equal(defaultValue);
                chai.expect(list.getInputTargetBlock("ADD0").getFieldValue(field))
                    .to.equal(type === "math_number" ? 42 : value);
            });
        }
    });

    describe("compiling logic", () => {
        it("should handle all the logic blocks in the toolbox", (done: () => void) => {
            blockTestAsync("logic_all").then(done, done);
        });

        it("should handle all the logic operators", (done: () => void) => {
            blockTestAsync("logic_all_operators").then(done, done);
        });

        it("should handle non-number inputs in logic operators", (done: () => void) => {
            blockTestAsync("logic_non_numeric").then(done, done);
        });

        it("should handle literals being compared", (done: () => void) => {
            blockTestAsync("compare_literals").then(done, done);
        });
    });

    describe("compiling math", () => {
        it("should handle all the math operators", (done: () => void) => {
            blockTestAsync("math_operators").then(done, done);
        });

        it("should handle all the math library functions", (done: () => void) => {
            blockTestAsync("math_library").then(done, done);
        });

        it("should handle exponentiation operator", (done: () => void) => {
            blockTestAsync("math_exponents").then(done, done);
        });
    });

    describe("compiling text", () => {
        it("should preserve field-level fixed instances and reject local-variable arguments", async () => {
            const source = "pickerTest.chooseAsset(pickerAssets.allowed)";
            const restored = await roundTripPickerSource(source);
            chai.assert.deepEqual(sourceCalls(restored), sourceCalls(source), restored);
            const { result } = await decompilePickerSource(
                "let local = pickerAssets.allowed;\npickerTest.chooseAsset(local);");
            const xml = Blockly.utils.xml.textToDom(result.outfiles[pxt.MAIN_BLOCKS]);
            chai.assert.equal(xml.querySelectorAll('block[type="picker_choose_asset"]').length, 0);
            chai.assert.isAtLeast(xml.querySelectorAll('block[type="typescript_statement"]').length, 1);
        });

        it("should keep indirect receivers of a field-level fixed-instance picker as TypeScript", async () => {
            const direct = "pickerDevices.second.action()";
            chai.assert.deepEqual(sourceCalls(await roundTripPickerSource(direct)), sourceCalls(direct));
            const { result } = await decompilePickerSource("let device = pickerDevices.first;\ndevice.action();");
            const xml = Blockly.utils.xml.textToDom(result.outfiles[pxt.MAIN_BLOCKS]);
            chai.assert.equal(xml.querySelectorAll('block[type="picker_device_action"]').length, 0);
            chai.assert.isAtLeast(xml.querySelectorAll('block[type="typescript_statement"]').length, 1);
        });

        it("should combine field options keyed by the parameter and block definition names", async () => {
            const info = await getBlocksInfoAsync();
            const param = pxt.blocks.compileInfo(info.apis.byQName["pickerTest.chooseMixed"]).actualNameToParam["value"];
            chai.assert.deepEqual(param.fieldOptions, { enumNames: "PickerMonster", width: "300" });
            const workspace = new Blockly.Workspace();
            try {
                chai.assert.equal(workspace.newBlock("picker_choose_mixed").getFieldValue("choice"), "PickerMonster.Zombie");
            } finally {
                workspace.dispose();
            }
        });

        it("should treat fixedInstances=false as off", async () => {
            const info = await getBlocksInfoAsync();
            const param = pxt.blocks.compileInfo(info.apis.byQName["pickerTest.chooseDisabledAsset"]).actualNameToParam["value"];
            chai.assert.isFalse(pxt.blocks.hasGridPickerFixedInstances(param));
            chai.assert.isUndefined(pxt.blocks.getGridPickerDropdownValues(info.apis, param));
        });

        it("should select the option a constant alias default stands for", async () => {
            await getBlocksInfoAsync();
            const workspace = new Blockly.Workspace();
            try {
                chai.assert.equal(workspace.newBlock("picker_choose_alias").getFieldValue("choice"), "PickerAnimal.Cow");
            } finally {
                workspace.dispose();
            }
        });

        it("should apply the selected source enum's constant-emission policy", async () => {
            const source = [
                "pickerTest.chooseItem(IRON_SHOVEL)",
                "pickerTest.chooseItem(IRON_PICKAXE)",
                "pickerTest.chooseItem(PickerAnimal.Chicken)"
            ].join("\n");
            const restored = await roundTripPickerSource(source);
            chai.assert.deepEqual(sourceCalls(restored), sourceCalls(source), restored);
        });

        it("should generate picker snippets that compile back through their dropdown fields", async () => {
            const { program, info } = await decompilePickerSource("");
            const checker = program.getTypeChecker();
            for (const qName of ["pickerTest.chooseMount", "pickerTest.chooseItem", "pickerTest.chooseAsset", "pickerTest.chooseFeatured"]) {
                let declaration: ts.FunctionDeclaration;
                const visit = (node: ts.Node) => {
                    if (ts.isFunctionDeclaration(node) && node.name) {
                        const symbol = checker.getSymbolAtLocation(node.name);
                        if (symbol && checker.getFullyQualifiedName(symbol) === qName) declaration = node;
                    }
                    ts.forEachChild(node, visit);
                };
                program.getSourceFiles().forEach(file => visit(file));
                chai.assert.isDefined(declaration);
                const snippet = pxtc.service.snippetStringify(pxtc.service.getSnippet({
                    apis: info.apis, blocksInfo: info, checker, takenNames: {}
                }, info.apis.byQName[qName], declaration));
                if (qName === "pickerTest.chooseFeatured") chai.assert.include(snippet, "PickerAnimal.Cow");
                const restored = await roundTripPickerSource(snippet);
                chai.assert.deepEqual(sourceCalls(restored), sourceCalls(snippet), snippet + "\n=>\n" + restored);
                const { result } = await decompilePickerSource(snippet);
                const xml = Blockly.utils.xml.textToDom(result.outfiles[pxt.MAIN_BLOCKS]);
                chai.assert.equal(xml.querySelectorAll('block[type="typescript_statement"]').length, 0);
                chai.assert.equal(xml.querySelectorAll('block[type="' + info.apis.byQName[qName].attributes.blockId + '"]').length, 1);
                const defaultWorkspace = new Blockly.Workspace();
                try {
                    const block = defaultWorkspace.newBlock(info.apis.byQName[qName].attributes.blockId);
                    chai.assert.equal(xml.querySelector('field[name="choice"]').textContent, block.getFieldValue("choice"),
                        "Block and text insertion must select the same default");
                } finally {
                    defaultWorkspace.dispose();
                }
            }
        });

        it("should decompile a value tagged with assetTags into the filtered shadow", async () => {
            const { result } = await decompilePickerSource("pickerTest.useFeatured(PickerAnimal.Cow)");
            chai.assert.isTrue(result.success, JSON.stringify(result.diagnostics));
            const xml = Blockly.utils.xml.textToDom(result.outfiles[pxt.MAIN_BLOCKS]);
            const field = xml.querySelector('block[type="picker_use_featured"] > value > shadow[type="picker_featured_shadow"] > field');
            chai.assert.equal(field?.textContent, "PickerAnimal.Cow");
        });

        it("should apply JRES symbolAttributes without changing the symbol that gets cached", async () => {
            const info = await getBlocksInfoAsync();
            const symbol = info.apis.byQName["pickerTest.chooseOverridden"];
            chai.assert.equal(symbol.attributes.block, "overridden %choice");
            chai.assert.deepEqual(symbol.attributes.paramFieldEditorOptions["choice"], { enumNames: "PickerAnimal", filter: "testlib:featured" });
            chai.assert.isUndefined(symbol.attributes.shim);
            const workspace = new Blockly.Workspace();
            try {
                const block = workspace.newBlock("picker_choose_overridden");
                chai.assert.include(block.toString(), "overridden");
                chai.assert.equal(block.getFieldValue("choice"), "PickerAnimal.Cow");
            } finally {
                workspace.dispose();
            }

            const cached = pxtc.Util.clone(pxtc.withoutSymbolAttributes(symbol));
            chai.assert.isUndefined(cached.unmodified);
            chai.assert.equal(cached.attributes.block, "original %choice");
            chai.assert.isUndefined(cached.attributes.paramFieldEditorOptions["choice"].filter);
            chai.assert.isUndefined(cached.parameters[0].default);

            const reloaded: pxtc.ApisInfo = { byQName: { [cached.qName]: cached }, jres: info.apis.jres };
            pxtc.applySymbolAttributes(reloaded);
            chai.assert.deepEqual(reloaded.byQName[cached.qName].attributes, symbol.attributes);
        });

        it("should round trip configured gridpicker enum sources and resolved parameter names", async () => {
            await getBlocksInfoAsync();
            const source = [
                "pickerTest.chooseMount(PickerAnimal.Chicken);",
                "pickerTest.chooseMount(PickerMonster.Husk);",
                "pickerTest.chooseMount(pickerTest.mount(PickerAnimal.Cow));",
                "pickerTest.chooseMount(PICKER_CHICKEN);"
            ].join("\n");
            const host = await BlocklyCompilerTestHost.createTestHostAsync();
            const readFile = host.readFile.bind(host);
            host.readFile = (pkg, name) => pkg.id === "this" && name === pxt.MAIN_TS ? source : readFile(pkg, name);
            const options = await new pxt.MainPackage(host).getCompileOptionsAsync();
            options.ast = true;
            const compiled = pxtc.compile(options);
            chai.assert.isTrue(compiled.success, JSON.stringify(compiled.diagnostics));
            const info = pxtc.getBlocksInfo(pxtc.getApiInfo(compiled.ast, options.jres));
            const decompiled = pxtc.decompile(compiled.ast, options, pxt.MAIN_TS, true);
            chai.assert.isTrue(decompiled.success, JSON.stringify(decompiled.diagnostics));
            const workspace = new Blockly.Workspace();
            try {
                pxtblockly.domToWorkspaceNoEvents(Blockly.utils.xml.textToDom(decompiled.outfiles[pxt.MAIN_BLOCKS]), workspace);
                chai.assert.deepEqual(workspace.getBlocksByType("picker_choose_mount", false).map(block => block.getFieldValue("choice")), [
                    "PickerAnimal.Chicken", "PickerMonster.Husk", "PickerAnimal.Cow", "PickerAnimal.Chicken"
                ], decompiled.outfiles[pxt.MAIN_BLOCKS]);
                const result = await pxtblockly.compileAsync(workspace, info);
                chai.assert.deepEqual(sourceCalls(result.source), sourceCalls([
                    "pickerTest.chooseMount(PickerAnimal.Chicken)",
                    "pickerTest.chooseMount(PickerMonster.Husk)",
                    "pickerTest.chooseMount(PickerAnimal.Cow)",
                    "pickerTest.chooseMount(PickerAnimal.Chicken)"
                ].join("\n")));
            } finally {
                workspace.dispose();
            }
        });

        it("should constrain initial picker values without discarding restored enum choices", async () => {
            await getBlocksInfoAsync();
            const workspace = new Blockly.Workspace();
            try {
                const block = workspace.newBlock("picker_choose_mount");
                chai.assert.equal(block.getFieldValue("choice"), "PickerMonster.Zombie");
                block.setFieldValue("PickerAnimal.Chicken", "choice");
                chai.assert.equal(block.getFieldValue("choice"), "PickerAnimal.Chicken");
            } finally {
                workspace.dispose();
            }
        });

        it("should reject values outside configured gridpicker enum sources", async () => {
            const host = await BlocklyCompilerTestHost.createTestHostAsync();
            const readFile = host.readFile.bind(host);
            host.readFile = (pkg, name) => pkg.id === "this" && name === pxt.MAIN_TS
                ? "pickerTest.chooseMount(PickerUnsupported.Other);\npickerTest.chooseMount(42);" : readFile(pkg, name);
            const options = await new pxt.MainPackage(host).getCompileOptionsAsync();
            options.ast = true;
            const compiled = pxtc.compile(options);
            chai.assert.isTrue(compiled.success, JSON.stringify(compiled.diagnostics));
            const decompiled = pxtc.decompile(compiled.ast, options, pxt.MAIN_TS, true);
            const xml = Blockly.utils.xml.textToDom(decompiled.outfiles[pxt.MAIN_BLOCKS]);
            chai.assert.equal(xml.querySelectorAll('block[type="picker_choose_mount"]').length, 0);
            chai.assert.isAtLeast(xml.querySelectorAll('block[type="typescript_statement"]').length, 1);
        });

        it("should initialize color picker shadows in the parameter's requested mode", async () => {
            const info = await getBlocksInfoAsync();
            const coloredInfo = {
                ...info,
                blocks: info.blocks.concat({
                    attributes: { builtinBlockId: "makecode_color_picker", color: "#6554C0" }
                } as pxtc.SymbolInfo)
            };
            const workspace = new Blockly.Workspace();
            try {
                for (const format of ["hex", "rgb", "hsv", "hsl", "cmyk", "invalid"]) {
                    const value = pxtblockly.createShadowValue(coloredInfo, {
                        definitionName: "color", actualName: "color", type: "number",
                        shadowBlockId: "makecode_color_picker", defaultValue: "0x7f3fbf",
                        fieldOptions: { format }
                    });
                    const picker = Blockly.Xml.domToBlock(value.firstElementChild, workspace) as pxtblockly.ColorPickerBlock;
                    const preview = picker.getField("PREVIEW");
                    picker.updateColorPreview();
                    chai.assert.isTrue(picker.isShadow());
                    chai.assert.isTrue(preview.isVisible());
                    chai.assert.equal(picker.getColour().toLowerCase(), "#6554c0");
                    chai.assert.equal(picker.getFieldValue("FORMAT"), format === "invalid" ? "rgb" : format);
                    chai.assert.equal(pxtblockly.getColorPickerColor(picker), "#7F3FBF");
                    const mutation = value.querySelector("mutation");
                    chai.assert.equal(mutation.getAttribute("color"), "#6554C0");
                    chai.assert.isTrue(shouldDuplicateOnDrag(picker));
                    mutation.removeAttribute("hue");
                    mutation.removeAttribute("saturation");
                    mutation.removeAttribute("value");
                    const restored = Blockly.Xml.domToBlock(value.firstElementChild, workspace) as pxtblockly.ColorPickerBlock;
                    restored.updateBeforeRender();
                    chai.assert.include(restored.getField("PREVIEW").getText(), "#7F3FBF");
                    restored.dispose();
                    picker.setFieldValue("rgb", "FORMAT");
                    chai.assert.deepEqual([0, 1, 2].map(i => Math.round(Number(picker.getInputTargetBlock("INPUT" + i).getFieldValue("NUM")))), [127, 63, 191]);
                    picker.getInputTargetBlock("INPUT0").setFieldValue("255", "NUM");
                    picker.updateColorPreview();
                    chai.assert.include(picker.getField("PREVIEW").getText(), "#FF3FBF");
                    // An expression has no statically known preview, even if another channel is literal.
                    const input = picker.getInput("INPUT0");
                    input.connection.setShadowDom(null);
                    chai.assert.isUndefined(pxtblockly.getColorPickerColor(picker));
                    picker.updateColorPreview();
                    chai.assert.isFalse(preview.isVisible());
                    picker.dispose();
                }
            }
            finally {
                workspace.dispose();
            }
        });

        it("should share named picker defaults without taking another contributor's settings", async () => {
            const info = await getBlocksInfoAsync();
            const contributor = (id: string, color: string, format: string, value: string): pxtc.SymbolInfo => ({
                name: id, namespace: "test", fileName: "test.ts", kind: pxtc.SymbolKind.Function, retType: "number",
                attributes: {
                    blockId: id, builtinBlockId: "makecode_color_picker", color,
                    paramFieldEditorOptions: { value: { format } },
                    paramDefl: { value }, callingConvention: pxtc.ir.CallingConvention.Plain
                },
                parameters: [{ name: "value", type: "number", description: "", default: value }]
            });
            const first = contributor("other_picker", "#008800", "rgb", "0xff0000");
            const selected = contributor("test_color_picker", "#6554C0", "hex", "0x7f3fbf");
            const namedInfo = {
                ...info, blocks: info.blocks.concat(first, selected),
                blocksById: {
                    ...info.blocksById, other_picker: first, test_color_picker: selected
                }
            };
            const shadow = pxtblockly.createShadowValue(namedInfo, {
                definitionName: "color", actualName: "color", type: "number", shadowBlockId: "test_color_picker"
            }).firstElementChild;
            const otherShadow = pxtblockly.createShadowValue(namedInfo, {
                definitionName: "color", actualName: "color", type: "number", shadowBlockId: "other_picker"
            }).firstElementChild;
            const standalone = pxtblockly.createToolboxBlock(namedInfo, selected, pxt.blocks.compileInfo(selected));
            chai.assert.equal(shadow.getAttribute("type"), "makecode_color_picker");
            chai.assert.equal(shadow.innerHTML, standalone.innerHTML);
            chai.assert.equal(shadow.querySelector("mutation").getAttribute("color"), "#6554C0");
            chai.assert.equal(otherShadow.querySelector("mutation").getAttribute("color"), "#008800");
            chai.assert.equal(shadow.querySelector('field[name="FORMAT"]').textContent, "hex");
            chai.assert.equal(shadow.querySelector('field[name="TEXT"]').textContent, "#7F3FBF");
            const workspace = new Blockly.Workspace();
            try {
                const picker = Blockly.Xml.domToBlock(shadow, workspace);
                const unmarked = Blockly.Xml.domToBlock(otherShadow, workspace);
                const standalonePicker = Blockly.Xml.domToBlock(pxtblockly.createToolboxBlock(namedInfo, selected, pxt.blocks.compileInfo(selected)), workspace);
                chai.assert.isTrue(shouldDuplicateOnDrag(picker));
                chai.assert.isTrue(shouldDuplicateOnDrag(unmarked));
                chai.assert.isFalse(shouldDuplicateOnDrag(standalonePicker));
                const restored = Blockly.Xml.domToBlock(Blockly.Xml.blockToDom(picker, true) as Element, workspace);
                chai.assert.isTrue(shouldDuplicateOnDrag(restored));
            }
            finally {
                workspace.dispose();
            }
        });

        it("should handle the text blocks", (done: () => void) => {
            blockTestAsync("text").then(done, done);
        });

        it("should handle text join", (done: () => void) => {
            blockTestAsync("text_join").then(done, done);
        });
    });

    describe("compiling loops", () => {
        it("should handle the loops blocks", (done: () => void) => {
            blockTestAsync("loops").then(done, done);
        });

        it("should generate proper variable declarations for loop variables", (done: () => void) => {
            blockTestAsync("loops_local_variables").then(done, done);
        });
    });

    describe("compiling variables", () => {
        it("should handle the variables blocks", (done: () => void) => {
            blockTestAsync("variables").then(done, done);
        });

        it("should change invalid names and preserve unicode names", (done: () => void) => {
            blockTestAsync("variables_names").then(done, done);
        });

        it("should change variable names that collide with tagged template function names", (done: () => void) => {
            blockTestAsync("tagged_template_variable").then(done, done);
        });

        it("should change function names that collide with tagged template function names", (done: () => void) => {
            blockTestAsync("tagged_template_function").then(done, done);
        });

        it("should change variable and function names that collide with namespace names", (done: () => void) => {
            blockTestAsync("namespace_variable_rename").then(done, done);
        });

        it("should change reserved names", (done: () => void) => {
            blockTestAsync("variables_reserved_names").then(done, done);
        });

        it("should change variable names when escaped name matches", (done: () => void) => {
            blockTestAsync("escaped_name_equal").then(done, done);
        });

        it("should handle collisions with variables declared by the destructuring mutator", (done: () => void) => {
            blockTestAsync("old_radio_mutator").then(done, done);
        });

        it("should handle collisions with variables declared by callback arguments", (done: () => void) => {
            blockTestAsync("new_radio_block").then(done, done);
        });

        it("should handle collisions with variables declared by the minecraft destructuring mutator", (done: () => void) => {
            blockTestAsync("mc_old_chat_blocks").then(done, done);
        });

        it("should handle collisions with variables declared by optional callback arguments", (done: () => void) => {
            blockTestAsync("mc_chat_blocks").then(done, done);
        });

        it("should hoist variable declarations when the first set references the target", (done: () => void) => {
            blockTestAsync("self_reference_vars").then(done, done);
        });

        it("should allow variables declared in a for-loop at the top of on-start", (done: () => void) => {
            blockTestAsync("on_start_with_for_loop").then(done, done);
        });

        it("should handle variables declared within grey blocks", (done: () => void) => {
            blockTestAsync("grey_block_declared_vars").then(done, done);
        });

        it("should declare variable types when the initializer expression has a generic type", (done: () => void) => {
            blockTestAsync("array_type_declaration_in_set").then(done, done);
        });

        it("shouldn't pollute the global primitive types when unifying variables", (done: () => void) => {
            blockTestAsync("primitive_type_inference").then(done, done);
        });
    });

    describe("compiling functions", () => {
        describe("inferring array parameter elements", () => {
            const element = `<block type="lists_index_get">
                <value name="LIST"><block type="argument_reporter_array"><field name="VALUE">list</field></block></value>
                <value name="INDEX"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
            </block>`;
            const log = `<block type="console_log"><value name="text">${element}</value>`;
            const setPosition = `<block type="spritesetpos">
                <value name="sprite">${element}</value>
                <value name="x"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
                <value name="y"><shadow type="math_number"><field name="NUM">0</field></shadow></value>`;
            const setValue = `<block type="StatusBarSprite_blockCombine_set">
                <field name="property">StatusBarSprite.value@set</field>
                <value name="statusbar">${element}</value>
                <value name="value"><shadow type="math_number"><field name="NUM">1</field></shadow></value>`;
            const push = `<block type="array_push">
                <value name="list"><block type="argument_reporter_array"><field name="VALUE">list</field></block></value>
                <value name="value">${element}</value>`;
            const createStatusBar = `<block type="statusbars_create">
                <value name="width"><shadow type="math_number"><field name="NUM">20</field></shadow></value>
                <value name="height"><shadow type="math_number"><field name="NUM">4</field></shadow></value>
                <value name="kind"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
            </block>`;
            const arrayOf = (item: string) => `<block type="lists_create_with">
                <mutation items="1"/>
                <value name="ADD0">${item}</value>
            </block>`;
            const callTest = (argument: string) => `<block type="function_call">
                <mutation name="test" functionid="test">
                    <arg name="list" id="list-parameter" type="Array"/>
                </mutation>
                <value name="list-parameter">${argument}</value>
            </block>`;

            async function testArrayParameterAsync(body: string, expected: string, extraBlocks = "", expectedDiagnosticCodes: number[] = []): Promise<void> {
                const info = await getBlocksInfoAsync();
                const workspace = new Blockly.Workspace();
                try {
                    pxtblockly.domToWorkspaceNoEvents(Blockly.utils.xml.textToDom(`
                        <xml xmlns="https://developers.google.com/blockly/xml">
                            <variables><variable id="sprite">sprite</variable><variable id="value">value</variable><variable id="statusbar">statusbar</variable></variables>
                            <block type="function_definition">
                                <mutation name="test" functionid="test">
                                    <arg name="list" id="list-parameter" type="Array"/>
                                </mutation>
                                <field name="function_name">test</field>
                                <value name="list-parameter">
                                    <shadow type="argument_reporter_array"><field name="VALUE">list</field></shadow>
                                </value>
                                <statement name="STACK">${body}</statement>
                            </block>
                            ${extraBlocks}
                        </xml>`), workspace);
                    const result = await pxtblockly.compileAsync(workspace, info);
                    chai.expect(result.diagnostics.length).to.equal(0);
                    chai.expect(result.source.trim().replace(/\s+/g, " ")).to.equal(expected.trim().replace(/\s+/g, " "));

                    const host = await BlocklyCompilerTestHost.createTestHostAsync();
                    const options = await new pxt.MainPackage(host).getCompileOptionsAsync();
                    options.fileSystem[pxt.MAIN_TS] = result.source;
                    const compiled = pxtc.compile(options);
                    chai.expect(compiled.diagnostics.map(diagnostic => diagnostic.code)).to.deep.equal(expectedDiagnosticCodes);
                    chai.expect(compiled.success).to.equal(expectedDiagnosticCodes.length === 0);
                }
                finally {
                    workspace.dispose();
                }
            }

            it("should preserve Sprite assignments after an unconstrained read and a for-of loop", async () => {
                await testArrayParameterAsync(`
                    ${log}
                        <next><block type="controls_for_of">
                            <field name="VAR" id="value">value</field>
                            <value name="LIST"><block type="argument_reporter_array"><field name="VALUE">list</field></block></value>
                            <next><block type="spritesetpos">
                                <value name="sprite"><block type="variables_get"><field name="VAR" id="sprite">sprite</field></block></value>
                                <value name="x"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
                                <value name="y"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
                                <next><block type="variables_set">
                                    <field name="VAR" id="sprite">sprite</field>
                                    <value name="VALUE">${element}</value>
                                </block></next>
                            </block></next>
                        </block></next>
                    </block>`, `
                    let sprite: Sprite = null
                    function test (list: Sprite[]) {
                        console.log("" + (list[0]))
                        for (let value of list) {
                        }
                        sprite.setPosition(0, 0)
                        sprite = list[0]
                    }`);
            });

            it("should fall back to any[] for unresolved nested array elements", async () => {
                await testArrayParameterAsync(`
                    ${log}
                        <next><block type="array_reverse"><value name="list">${element}</value></block></next>
                    </block>`, `
                    function test (list: any[]) {
                        console.log("" + (list[0]))
                        list[0].reverse()
                    }`);
            });

            for (const withPush of [false, true]) {
                it(`should infer Sprite[] from base-only ${withPush ? "and generic " : ""}operations even when passed status bars`, async () => {
                    await testArrayParameterAsync(`
                        ${log}<next>${setPosition}
                            ${withPush ? `<next>${push}</block></next>` : ""}
                        </block></next></block>`, `
                        function test (list: Sprite[]) {
                            console.log("" + (list[0]))
                            list[0].setPosition(0, 0)
                            ${withPush ? "list.push(list[0])" : ""}
                        }
                        test([statusbars.create(20, 4, 0)])`, `
                        <block type="pxt-on-start"><statement name="HANDLER">
                            ${callTest(arrayOf(createStatusBar))}
                        </statement></block>`);
                });
            }

            it("should reject plain sprites passed to an array function that assigns to a status-bar variable", async () => {
                const plainSprite = `<block type="lists_index_get">
                    <value name="LIST"><block type="test_all_sprites"/></value>
                    <value name="INDEX"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
                </block>`;
                await testArrayParameterAsync(`
                    ${log}<next><block type="variables_set">
                        <field name="VAR" id="statusbar">statusbar</field>
                        <value name="VALUE">${element}</value>
                        <next>${setPosition}</block></next>
                    </block></next></block>`, `
                    function test (list: StatusBarSprite[]) {
                        console.log("" + (list[0]))
                        statusbar = list[0]
                        list[0].setPosition(0, 0)
                    }
                    let statusbar: StatusBarSprite = null
                    statusbar = statusbars.create(20, 4, 0)
                    test([testTypes.allSprites()[0]])`, `
                    <block type="pxt-on-start"><statement name="HANDLER">
                        <block type="variables_set">
                            <field name="VAR" id="statusbar">statusbar</field>
                            <value name="VALUE">${createStatusBar}</value>
                            <next>${callTest(arrayOf(plainSprite))}</next>
                        </block>
                    </statement></block>`, [2345]);
            });

            for (const subclassFirst of [false, true]) {
                it(`should retain subclass receiver constraints with the ${subclassFirst ? "subclass" : "base"} method first`, async () => {
                    const first = subclassFirst ? setValue : setPosition;
                    const second = subclassFirst ? setPosition : setValue;
                    const positionSource = "list[0].setPosition(0, 0)";
                    const valueSource = "list[0].value = 1";
                    await testArrayParameterAsync(`
                        ${log}<next>${first}<next>${second}</block></next></block></next></block>`, `
                        function test (list: StatusBarSprite[]) {
                            console.log("" + (list[0]))
                            ${subclassFirst ? valueSource : positionSource}
                            ${subclassFirst ? positionSource : valueSource}
                        }`);
                });
            }

            for (const subclassFirst of [false, true]) {
                it(`should retain subclass argument constraints with the ${subclassFirst ? "subclass" : "base"} call first`, async () => {
                    const call = (name: string, type: string) => `<block type="function_call">
                        <mutation name="${name}" functionid="${name}">
                            <arg name="value" id="${name}-argument" type="${type}"/>
                        </mutation>
                        <value name="${name}-argument">${element}</value>`;
                    const definition = (name: string, type: string) => `<block type="function_definition">
                        <mutation name="${name}" functionid="${name}">
                            <arg name="value" id="${name}-argument" type="${type}"/>
                        </mutation>
                        <field name="function_name">${name}</field>
                        <value name="${name}-argument">
                            <shadow type="argument_reporter_custom">
                                <mutation typename="${type}"/>
                                <field name="VALUE">value</field>
                            </shadow>
                        </value>
                    </block>`;
                    const base = call("takeSprite", "Sprite");
                    const subclass = call("takeStatusBar", "StatusBarSprite");
                    await testArrayParameterAsync(`
                        ${log}<next>${subclassFirst ? subclass : base}
                            <next>${subclassFirst ? base : subclass}</block></next>
                        </block></next></block>`, `
                        function takeSprite (value: Sprite) {
                        }
                        function test (list: StatusBarSprite[]) {
                            console.log("" + (list[0]))
                            ${subclassFirst ? "takeStatusBar" : "takeSprite"}(list[0])
                            ${subclassFirst ? "takeSprite" : "takeStatusBar"}(list[0])
                        }
                        function takeStatusBar (value: StatusBarSprite) {
                        }`, definition("takeSprite", "Sprite") + definition("takeStatusBar", "StatusBarSprite"));
                });

                it(`should preserve child refinements with push ${subclassFirst ? "after" : "before"} the subclass constraint`, async () => {
                    await testArrayParameterAsync(`
                        ${log}<next>${setPosition}
                            <next>${subclassFirst ? setValue : push}
                                <next>${subclassFirst ? push : setValue}</block></next>
                            </block></next>
                        </block></next></block>`, `
                        function test (list: StatusBarSprite[]) {
                            console.log("" + (list[0]))
                            list[0].setPosition(0, 0)
                            ${subclassFirst ? "list[0].value = 1" : "list.push(list[0])"}
                            ${subclassFirst ? "list.push(list[0])" : "list[0].value = 1"}
                        }`);
                });

                it(`should retain subclass assignments with the ${subclassFirst ? "assignment" : "base method"} first`, async () => {
                    const assignment = `<block type="variables_set">
                        <field name="VAR" id="statusbar">statusbar</field>
                        <value name="VALUE">${element}</value>`;
                    await testArrayParameterAsync(`
                        ${log}<next>${subclassFirst ? assignment : setPosition}
                            <next>${subclassFirst ? setPosition : assignment}</block></next>
                        </block></next></block>`, `
                        function test (list: StatusBarSprite[]) {
                            console.log("" + (list[0]))
                            ${subclassFirst ? "statusbar = list[0]" : "list[0].setPosition(0, 0)"}
                            ${subclassFirst ? "list[0].setPosition(0, 0)" : "statusbar = list[0]"}
                        }
                        let statusbar: StatusBarSprite = null
                        statusbar = statusbars.create(20, 4, 0)`, `
                        <block type="pxt-on-start"><statement name="HANDLER">
                            <block type="variables_set">
                                <field name="VAR" id="statusbar">statusbar</field>
                                <value name="VALUE">${createStatusBar}</value>
                            </block>
                        </statement></block>`);
                });
            }
        });

        it("should handle name collisions", (done: () => void) => {
            blockTestAsync("functions_names").then(done, done);
        });

        it("should handle function declarations", (done: () => void) => {
            blockTestAsync("functions_v2").then(done, done);
        });

        it("should handle function reporters", (done: () => void) => {
            blockTestAsync("functions_v2_reporters").then(done, done);
        });

        it("should narrow variable types when used as function call arguments", (done: () => void) => {
            blockTestAsync("function_call_inference").then(done, done);
        });

        it("should handle return statements", (done: () => void) => {
            blockTestAsync("return_statement").then(done, done);
        });

        it("should handle return statements in event handlers", (done: () => void) => {
            blockTestAsync("return_statement_outside_function").then(done, done);
        });

        it("should handle functions that return values", (done: () => void) => {
            blockTestAsync("function_output").then(done, done);
        });

        it("should ignore nullish types when inferring function return types", (done: () => void) => {
            blockTestAsync("function_nullish_return").then(done, done);
        });

        it("should output a return type for recursive functions", (done: () => void) => {
            blockTestAsync("function_recursion").then(done, done);
        });

        it("should bail out of type checking when a recursive function calls itself", (done: () => void) => {
            blockTestAsync("function_bad_recursion").then(done, done);
        });

        it("should handle an array of arrays as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_arrays").then(done, done);
        })

        it("should handle an array of strings as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_strings").then(done, done);
        })

        it("should handle a variable as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_variable").then(done, done);
        })

        it("should handle an array of variables as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_variables").then(done, done);
        })

        it("should handle an empty array as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_empty").then(done, done);
        })

        it("should handle an array of booleans as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_booleans").then(done, done);
        })

        it("should handle an array of empty arrays as array argument", (done: () => void) => {
            blockTestAsync("array_parameter_empty_arrays").then(done, done);
        })

        it("should perform type inference on array arguments", (done: () => void) => {
            blockTestAsync("array_parameter_type_inference").then(done, done);
        })

        it("should infer array parameter elements used by a method after an unconstrained read", async () => {
            await blockTestAsync("array_parameter_element_inference", async result => {
                chai.expect(result.diagnostics.length).to.equal(0);

                const host = await BlocklyCompilerTestHost.createTestHostAsync();
                const options = await new pxt.MainPackage(host).getCompileOptionsAsync();
                options.fileSystem[pxt.MAIN_TS] = result.source;
                const python = pxtc.service.performOperation("pydecompile", {
                    options,
                    fileName: pxt.MAIN_TS
                }) as pxtc.transpile.TranspileResult;

                chai.expect(python.diagnostics.length).to.equal(0);
                chai.expect(python.success).to.equal(true);
                chai.expect(python.outfiles[pxt.MAIN_PY]).to.contain("List[Sprite]");
                chai.expect(python.outfiles[pxt.MAIN_PY]).to.contain(".set_position(");
                chai.expect(python.outfiles[pxt.MAIN_PY]).not.to.contain(".setPosition(");
            });
        });
    });

    describe("compiling special blocks", () => {
        it("should compile the predicate in pause until", done => {
            blockTestAsync("pause_until").then(done, done);
        });

        it("should implicitly convert arguments marked as toString to a string", done => {
            blockTestAsync("to_string_arg").then(done, done);
        });

        it("should convert handler parameters to draggable variables", done => {
            blockTestAsync("draggable_parameters").then(done, done);
        });

        it("should set the right check for primitive draggable parameters in blockly loader", done => {
            blockTestAsync("draggable_primitive_reporter").then(done, done);
        });

        it("should convert enums to constants when emitAsConstant is set", done => {
            blockTestAsync("enum_constants").then(done, done);
        });

        it("should compile gridTemplate blocks to template strings", done => {
            blockTestAsync("grid_template_string").then(done, done);
        })

        it ("should handle forceStatement blocks", done => {
            blockTestAsync("force_statement").then(done, done);
        })
    });

    describe("compiling expandable blocks", () => {
        it("should handle blocks with optional arguments", done => {
            blockTestAsync("expandable_basic").then(done, done);
        });
    });

    describe("compiling ENUM_GET blocks", () => {
        it("should handle simple enum values", done => {
            blockTestAsync("enum_define").then(done, done);
        });

        describe("with start value set", () => {
            it("should handle conformant values", done => {
                blockTestAsync("enum_define_start_value").then(done, done);
            });

            it("should compile values even if they are invalid", done => {
                blockTestAsync("enum_define_start_value_bad_start").then(done, done);
            });
        });

        describe("with bit mask set", () => {
            it("should handle conformant values", done => {
                blockTestAsync("enum_define_bit_mask").then(done, done);
            });

            it("should compile values even if they are invalid", done => {
                blockTestAsync("enum_define_bit_mask_bad_values").then(done, done);
            });
        });
    });

    describe("compiling KIND_GET blocks", () => {
        it("should declare namespaces for declared kinds", done =>{
            blockTestAsync("sprite_kind").then(done, done);
        });
    });

    describe("compiling events blocks", () => {
        it("should handle APIs where the handler's type uses the Action alias", done => {
            blockTestAsync("action_event").then(done, done);
        });

        it("should handle events with blockAliasFor set", done => {
            blockTestAsync("event_block_alias_for").then(done, done);
        });

        it("should handle events with draggableParameters=reporter and optionalVariableArgs", done => {
            blockTestAsync("variable_reporter_args").then(done, done);
        });
    })

    describe("compiling variable set", () => {
        it("should attempt narrow types to the most specific type when set", done => {
            blockTestAsync("inheritance").then(done, done);
        });
    })
});