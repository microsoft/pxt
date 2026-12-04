/// <reference path="../../webapp/src/components/musicEditor/types.d.ts" />
/// <reference path="../../webapp/src/semantic-jquery.d.ts" />

import * as Blockly from "blockly";
import * as pxtblockly from "../../pxtblocks";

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
});
