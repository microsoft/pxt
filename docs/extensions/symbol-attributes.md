# Changing blocks from another package

An extension can change how blocks from one of its dependencies look and
behave in the editor, without editing that dependency. You declare the changes
in one of your extension's JRES files, using the same attribute names you
would write in a `//%` comment.

The changes only apply to projects that use your extension. Projects that use
the dependency on its own see it unchanged.

## Key terms

| Term | Meaning |
| ---- | ------- |
| Comment attribute | A `//% name=value` annotation on an API, such as `block`, `group`, or `x.defl`. See [Defining blocks](/defining-blocks). |
| Symbol | An API with a qualified name, such as `motors.run` or `Direction.Left`. |
| `symbolAttributes` | A JRES property that maps symbol names to the attributes your extension adds or changes. |

## Adding and changing attributes

**Use case:** your `my-robot` extension depends on a `motors` extension. You
want its `run` block to be in a **Drive** group, have friendlier text, and
start at half speed.

Add a `symbolAttributes` map to any entry in one of your extension's JRES
files:

```json
{
    "*": {
        "namespace": "myRobot"
    },
    "blockChanges": {
        "symbolAttributes": {
            "motors.run": {
                "block": "drive at %speed",
                "group": "Drive",
                "speed.defl": 50,
                "weight": 90
            }
        }
    }
}
```

Each value works as if it had been written on the symbol's own comment, after
everything that's already there. Attributes you add are combined with the
existing ones, so `speed.defl` only changes that one default and other
parameter defaults stay as they are. Values can be strings, numbers, or
`true`/`false`.

## Removing attributes

**Use case:** the `motors` extension puts `run` in an advanced category, and
your extension wants it in the main one.

Set the attribute to `null`:

```json
"symbolAttributes": {
    "motors.run": {
        "advanced": null
    }
}
```

`null` removes a top-level attribute. Parameter attributes such as
`speed.defl` can be changed but not removed.

## What you can't change

The compiler reads some attributes straight from the source when it builds
the program, such as `shim`, `async`, and `jres`. Changing them here would
make the blocks disagree with the code that runs, so MakeCode skips them and
writes a console warning. The same happens if a symbol can't be found.

If you change a block's text, include translations for it with
`block.loc.<language>` keys, for example `"block.loc.fr": "rouler à %speed"`.
Translations of the original text are no longer used once its text changes.

## Agent Notes

### Where changes apply

- `pxtc.applySymbolAttributes(apis)` applies every JRES `symbolAttributes`
  entry to the assembled `ApisInfo`. It runs at the end of
  `internalGetApiInfo` and in the webapp's `getCachedApiInfoAsync`, both after
  JRES icons are resolved.
- JRES entries are merged in `sortedDeps()` order, so a package's changes are
  applied after its dependencies' changes. When two packages set the same
  attribute on a symbol, the later one wins and a warning is logged.
- `packageName` on the JRES entry is set by the package loader. It is shared
  with `assetTags` and isn't read from authored JRES.
- Leave the entry's mime type unset, or use a non-asset type. An image,
  animation, song, or JSON mime type makes it load as an empty asset.

### Parsing and merging

- Each key and value becomes a `//% key="value"` line, or `/** value */` for
  `jsDoc`, which is parsed with `parseCommentString`. Anything still equal to
  the result of parsing an empty comment is ignored, so parser defaults don't
  overwrite existing values.
- Nested maps such as `paramDefl` and `paramFieldEditorOptions` are merged key
  by key, and `explicitDefaults` is unioned. Everything else replaces the old
  value.
- `updateBlockDef` runs again after a change, and parameter `default`,
  `description`, and `min`/`max` options are synced from the new attributes.
- Values that contain `"` or a newline, or a `jsDoc` containing `*/`, are
  rejected because the comment parser can't represent them.
- The blocked attributes are listed in `fixedSymbolAttributes` in
  `pxtlib/shared/commentattrs.ts`. Only add an attribute there if the compiler
  reads it from source when it emits code.

### Caching

- Per-package API info is cached by package alone, in the target bundle
  (`cfg.apiInfo`) and in the webapp's IndexedDB cache. Those entries must not
  contain another package's changes.
- Each changed symbol keeps `unmodified` attributes and parameters.
  `pxtc.withoutSymbolAttributes` returns the symbol as its package declared it.
  It's used by `cleanApiForCache` in the webapp and before bundling API info in
  `buildTargetCoreAsync`. Changes are applied again when the cached info is
  loaded.
- The `unmodified` copy is taken before localization, so it's untranslated.

### Localization

- When a change replaces `block`, `jsDoc`, or `ariaLabel`, `localizeApisAsync`
  ignores the original's translations. It uses a `locs` entry only if the
  change itself added or changed it.
