import * as Blockly from "blockly";
import * as pxtblockly from "../../pxtblocks";
import { renderCodeCard } from "../../pxtblocks/codecardRenderer";
import { FieldScopedValueSelector } from "../../pxtblocks/fields/field_scopedvalueselector";

describe("block code cards", () => {
    const id = "test_code_card";
    const emptyInfo: pxtc.BlocksInfo = {
        apis: { byQName: {}, jres: {} },
        blocks: [],
        blocksById: {},
        enumsByName: {},
        kindsByName: {}
    };
    let previousInfo: pxtc.BlocksInfo;

    beforeEach(() => {
        previousInfo = pxtblockly.cachedBlockInfo;
        pxtblockly.initialize(emptyInfo);
        pxtblockly.builtinBlocks();
    });

    afterEach(() => {
        pxtblockly.cleanBlocks();
        delete Blockly.Blocks[id];
        pxtblockly.injectBlocks(previousInfo || emptyInfo);
    });

    function eventSymbol(name: string, handlerParameter: string, blockAliasFor?: string): pxtc.SymbolInfo {
        const block = "on item dropped";
        return {
            qName: "events." + name,
            name,
            namespace: "events",
            fileName: "main.ts",
            kind: pxtc.SymbolKind.Function,
            retType: "void",
            parameters: [{
                name: "handler",
                description: "",
                type: "(item: number) => void",
                handlerParameters: [{ name: handlerParameter, type: "number" }]
            }],
            attributes: {
                blockId: id,
                block,
                blockAliasFor,
                _def: pxtc.parseBlockDefinition(block),
                paramDefl: {},
                callingConvention: pxtc.ir.CallingConvention.Plain
            }
        };
    }

    function injectCard(fn: pxtc.SymbolInfo): pxt.CodeCard {
        pxtblockly.injectBlocks({
            ...emptyInfo,
            apis: { ...emptyInfo.apis, byQName: { [fn.qName]: fn } },
            blocks: [fn],
            blocksById: { [fn.attributes.blockId]: fn }
        });
        return Blockly.Blocks[fn.attributes.blockId].codeCard;
    }

    function headerText(card: pxt.CodeCard): string {
        // The block picture isn't what we're after here
        return renderCodeCard({ ...card, blocksXml: undefined }, { shortName: true }).querySelector(".header").textContent;
    }

    it("show the name of the API", () => {
        const card = injectCard(eventSymbol("onItemDropped", "item"));
        chai.assert.equal(headerText(card), "onItemDropped");
        chai.assert.equal(card.name, "events.onItemDropped");
    });

    it("show the name of the API that a block is an alias for", () => {
        const card = injectCard(eventSymbol("_onItemDropped", "item", "events.onItemDropped"));
        chai.assert.equal(headerText(card), "onItemDropped");
    });

    it("keep their names for combined property blocks", () => {
        const property = {
            ...eventSymbol("x", "item"),
            qName: "Sprite.x",
            name: "x",
            namespace: "Sprite",
            kind: pxtc.SymbolKind.Property,
            retType: "number",
            parameters: [] as pxtc.ParameterDesc[]
        };
        property.attributes = { ...property.attributes, blockCombine: true };
        const info = pxtc.getBlocksInfo({ byQName: { [property.qName]: property }, jres: {} });
        const setter = info.blocks.find(fn => fn.name === "@set@");
        const card = injectCard(setter);
        delete Blockly.Blocks[setter.attributes.blockId];

        chai.assert.notEqual(setter.qName, "Sprite.@set@");
        chai.assert.equal(card.name, "Sprite.@set@");
        chai.assert.equal(card.shortName, "@set@");
    });

    it("let the scoped value field find the symbol of an alias block", () => {
        const alias = eventSymbol("_onItemDropped", "aliasItem", "events.onItemDropped");
        const target = eventSymbol("onItemDropped", "targetItem");
        const card = injectCard(alias);

        const previousApiInfo = pxt.getBundledApiInfo;
        const workspace = new Blockly.Workspace();
        try {
            pxt.getBundledApiInfo = () => ({
                test: { apis: { byQName: { [alias.qName]: alias, [target.qName]: target } } } as pxt.PackageApiInfo
            });
            Blockly.Blocks.test_scope = { codeCard: card, init() { this.appendStatementInput("HANDLER"); } };
            Blockly.Blocks.test_statement = { init() { this.setPreviousStatement(true); this.appendValueInput("VALUE"); } };
            Blockly.Blocks.test_value = {
                init() {
                    this.setOutput(true);
                    this.appendDummyInput().appendField(new FieldScopedValueSelector("", { type: "number" } as any), "FIELD");
                }
            };
            const [scope, statement, value] = ["test_scope", "test_statement", "test_value"].map(type => workspace.newBlock(type));
            scope.getInput("HANDLER").connection.connect(statement.previousConnection);
            statement.getInput("VALUE").connection.connect(value.outputConnection);

            const field = value.getField("FIELD") as FieldScopedValueSelector;
            field.onDragEvent({ blocks: [value], isStart: false } as any);

            chai.assert.equal(field.getValue(), "aliasItem");
        } finally {
            workspace.dispose();
            pxt.getBundledApiInfo = previousApiInfo;
            ["test_scope", "test_statement", "test_value"].forEach(type => delete Blockly.Blocks[type]);
        }
    });
});
