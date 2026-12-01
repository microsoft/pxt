/// <reference path="../../webapp/src/components/musicEditor/types.d.ts" />
/// <reference path="../../webapp/src/semantic-jquery.d.ts" />

import * as Blockly from "blockly";
import * as pxtblockly from "../../pxtblocks";

describe("tutorial toolbox category visibility", () => {
    let shouldShowCategories: typeof import("../../webapp/src/tutorial").shouldShowTutorialCategories;

    before(async () => {
        await import("../../webapp/src/app");
        shouldShowCategories = (await import("../../webapp/src/tutorial")).shouldShowTutorialCategories;
    });

    it("shows categories for normal projects", () => {
        chai.assert.isTrue(shouldShowCategories());
    });

    it("shows categories for tutorials without a flyout-only request", () => {
        chai.assert.isTrue(shouldShowCategories({}));
    });

    it("hides the categorized toolbox before unified-toolbox filters are ready", () => {
        chai.assert.isFalse(shouldShowCategories({ unifiedToolbox: true }));
    });

    it("supports the legacy flyout-only flag", () => {
        chai.assert.isFalse(shouldShowCategories({ flyoutOnly: true }));
    });

    it("allows an explicit categorized fallback when filtering fails", () => {
        chai.assert.isTrue(shouldShowCategories({ unifiedToolbox: true }, true));
    });

    it("honors an explicit flyout-only editor state", () => {
        chai.assert.isFalse(shouldShowCategories({}, false));
    });
});

describe("tutorial Toolbox title zoom", () => {
    let WorkspaceHeader: typeof import("../../webapp/src/tutorial").WorkspaceHeader;
    let workspace: Blockly.WorkspaceSvg;

    before(async () => {
        await import("../../webapp/src/app");
        WorkspaceHeader = (await import("../../webapp/src/tutorial")).WorkspaceHeader;
    });

    describe("tutorial toolbox parent overrides", () => {
        let Editor: typeof import("../../webapp/src/blocks").Editor;
        let workspace: Blockly.WorkspaceSvg;
        let previousWorkspace: Blockly.Workspace;
        let container: HTMLDivElement;

        before(async () => {
            await import("../../webapp/src/app");
            Editor = (await import("../../webapp/src/blocks")).Editor;
            previousWorkspace = Blockly.getMainWorkspace();
            container = document.createElement("div");
            container.style.width = "800px";
            container.style.height = "600px";
            document.body.appendChild(container);
            workspace = Blockly.inject(container, { sounds: false });
        });

        after(() => {
            workspace?.dispose();
            container?.remove();
            if (previousWorkspace) Blockly.common.setMainWorkspace(previousWorkspace);
        });

        function variant(id: string, inputName = "toPlay"): Element {
            const play: pxtc.SymbolInfo = {
                qName: "music.play",
                name: "play",
                namespace: "music",
                fileName: "main.ts",
                kind: pxtc.SymbolKind.Function,
                retType: "void",
                parameters: ["toPlay", "other"].map(name => ({ name, type: "number", description: "" })),
                attributes: pxtc.parseCommentString(`//% blockId=music_playable_play
                    //% block="play $toPlay $other"`)
            };
            const playable: pxtc.SymbolInfo = {
                ...play,
                name: id,
                qName: `music.${id}`,
                retType: "number",
                parameters: [],
                attributes: pxtc.parseCommentString(`//% blockId=${id}
                    //% block="${id}"
                    //% toolboxParent=music_playable_play
                    //% toolboxParentArgument=${inputName}`)
            };
            const info: pxtc.BlocksInfo = {
                apis: { byQName: {}, jres: {} },
                blocks: [play, playable],
                blocksById: { [play.attributes.blockId]: play, [id]: playable },
                enumsByName: {},
                kindsByName: {}
            };
            return pxtblockly.createToolboxBlock(info, playable, pxt.blocks.compileInfo(playable));
        }

        function override(input: string): Element {
            const block = Blockly.utils.xml.textToDom(`<block type="music_playable_play">
                <value name="toPlay">${input}</value>
                <field name="playbackMode">music.PlaybackMode.LoopingInBackground</field>
            </block>`);
            block.setAttribute("data-isBlockConfigOverride", "true");
            return block;
        }

        function assignmentOverride(input: string): Element {
            const block = Blockly.utils.xml.textToDom(`<block type="variables_set">
                <value name="VALUE">
                    <block type="music_playable_play">
                        <value name="toPlay">${input}</value>
                    </block>
                </value>
            </block>`);
            block.setAttribute("data-isBlockConfigOverride", "true");
            return block;
        }

        function chainedVariant(id: string): Element {
            const play: pxtc.SymbolInfo = {
                qName: "music.play",
                name: "play",
                namespace: "music",
                fileName: "main.ts",
                kind: pxtc.SymbolKind.Function,
                retType: "void",
                parameters: [{ name: "toPlay", type: "number", description: "" }],
                attributes: pxtc.parseCommentString(`//% blockId=music_playable_play
                    //% block="play $toPlay"`)
            };
            const middle: pxtc.SymbolInfo = {
                ...play,
                name: "middle",
                qName: "music.middle",
                retType: "number",
                parameters: [{ name: "innerArg", type: "number", description: "" }],
                attributes: pxtc.parseCommentString(`//% blockId=music_middle
                    //% block="middle $innerArg"
                    //% toolboxParent=music_playable_play
                    //% toolboxParentArgument=toPlay`)
            };
            const child: pxtc.SymbolInfo = {
                ...middle,
                name: id,
                qName: `music.${id}`,
                parameters: [],
                attributes: pxtc.parseCommentString(`//% blockId=${id}
                    //% block="${id}"
                    //% toolboxParent=music_middle
                    //% toolboxParentArgument=innerArg`)
            };
            const info: pxtc.BlocksInfo = {
                apis: { byQName: {}, jres: {} },
                blocks: [play, middle, child],
                blocksById: {
                    [play.attributes.blockId]: play,
                    [middle.attributes.blockId]: middle,
                    [id]: child
                },
                enumsByName: {},
                kindsByName: {}
            };
            return pxtblockly.createToolboxBlock(info, child, pxt.blocks.compileInfo(child));
        }

        function shown(entries: Element[]): Element[] {
            let result: Element[];
            const flyout = { show: (blocks: Element[]) => { result = blocks; }, scrollToStart: () => { } };
            Editor.prototype["showFlyoutInternal_"].call({ editor: { getFlyout: () => flyout } }, entries);
            return result;
        }

        it("replaces only the matching generated row, even when it comes before the override", () => {
            const song = variant("music_song_field_editor");
            const tone = variant("music_tone_playable");
            const configuredSong = override(`<shadow type="math_number"></shadow><block type="music_song_field_editor"></block>`);

            chai.assert.deepEqual(shown([song, tone, configuredSong]), [tone, configuredSong]);
        });

        it("also matches a configured shadow, but only in the same input", () => {
            const song = variant("music_song_field_editor");
            const otherInput = variant("music_song_field_editor", "other");
            const configuredSong = override(`<shadow type="music_song_field_editor"></shadow>`);

            chai.assert.deepEqual(shown([configuredSong, song, otherInput]), [configuredSong, otherInput]);
        });

        it("does not match an override's inactive fallback shadow", () => {
            const song = variant("music_song_field_editor");
            const configuredTone = override(`<shadow type="music_song_field_editor"></shadow><block type="music_tone_playable"></block>`);

            chai.assert.deepEqual(shown([song, configuredTone]), [song, configuredTone]);
        });

        it("does not hide generated rows when no override is shown", () => {
            const song = variant("music_song_field_editor");
            const tone = variant("music_tone_playable");

            chai.assert.deepEqual(shown([song, tone]), [song, tone]);
        });

        it("finds tracked metadata inside a set-variable wrapper and on cloned rows", () => {
            const song = variant("music_song_field_editor");
            const wrapped = Blockly.utils.xml.textToDom(`<block type="variables_set">
                <value name="VALUE"></value>
            </block>`);
            wrapped.querySelector("value").appendChild(song);
            const cloned = song.cloneNode(true) as Element;
            pxtblockly.copyToolboxParentInputInfo(song, cloned);

            const configuredSong = assignmentOverride(`<block type="music_song_field_editor"></block>`);
            chai.assert.deepEqual(shown([wrapped, cloned, configuredSong]), [configuredSong]);
        });

        it("matches an assignment override by its value-returning parent", () => {
            const song = variant("music_song_field_editor");
            const configuredSong = assignmentOverride(`<block type="music_song_field_editor"></block>`);

            chai.assert.deepEqual(shown([song, configuredSong]), [configuredSong]);
        });

        it("matches the recorded input through chained toolbox-parent wrappers", () => {
            const chained = chainedVariant("music_chained_child");
            const configuredChained = override(`<block type="music_middle">
                <value name="innerArg"><block type="music_chained_child"></block></value>
            </block>`);

            chai.assert.deepEqual(shown([chained, configuredChained]), [configuredChained]);
        });
    });

    beforeEach(() => {
        workspace = new Blockly.WorkspaceSvg(new Blockly.Options({ zoom: { startScale: 0.9 } }));
    });

    afterEach(() => {
        workspace.dispose();
    });

    function titleScale(scale: number) {
        workspace.scale = scale;
        const header = new WorkspaceHeader({});
        return header["headerStyle"](workspace)["--flyout-title-scale"];
    }

    it("keeps the original title size at the initial block zoom", () => {
        chai.assert.equal(titleScale(0.9), 1);
    });

    it("scales the title proportionally when zooming out", () => {
        chai.assert.closeTo(titleScale(0.45), 0.5, 0.001);
        chai.assert.closeTo(titleScale(0.2), 0.2 / 0.9, 0.001);
    });

    it("caps the title at its original size when zooming in", () => {
        chai.assert.equal(titleScale(1.8), 1);
    });

    it("uses the original size without a rendered block workspace", () => {
        const headlessWorkspace = new Blockly.Workspace();
        try {
            const header = new WorkspaceHeader({});
            chai.assert.equal(header["headerStyle"](headlessWorkspace)["--flyout-title-scale"], 1);
        } finally {
            headlessWorkspace.dispose();
        }
    });
});
