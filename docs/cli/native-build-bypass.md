# Emergency native-build bypass

Use this workaround only after building and testing your build-file changes locally.
It lets `pxt buildtarget` and `pxt ci` run their non-native checks without requiring
the cloud builder to use unpublished build files. Remove the opt-in after the emergency.

## Key terms

| Term | Meaning |
| --- | --- |
| Native build | Compiling the C/C++ and assembly code used by the target's firmware. |
| Build file | A `Makefile`, `CMakeLists.txt`, `sdkconfig.defaults`, or a file ending in `.mk`. |
| Comparison base | The Git commit or ref used to identify changes in the checked-out commit. |

## GitHub Actions

Set `PXT_SKIP_NATIVE_BUILD=1` on the target validation step. For pull requests,
PXT compares against the pull request's base commit. For pushes, it compares
against the previous commit. It fetches that commit if needed, so shallow checkouts work.

**Use case:** You have tested a build-file change locally and need an emergency
CI run to check the rest of the target.

```yaml
- name: Validate target without native builds (emergency only)
  env:
    PXT_SKIP_NATIVE_BUILD: "1"
  run: pxt ci
```

The bypass takes effect only if build files changed. PXT prints a warning listing
those files. TypeScript, API, documentation, and blocks checks still run, but no
new native images or offline HEX caches are generated. Existing native caches are
not refreshed, so a passing run does not validate firmware or offline images.

## Choosing a comparison base

Set `PXT_NATIVE_BUILD_BASE` when running outside a pull request or push event, or
when you need a different comparison base. The commit or ref must be available locally.

**Use case:** Compare committed changes against a fetched `origin/main` before
running target validation without native builds.

```sh
PXT_SKIP_NATIVE_BUILD=1 PXT_NATIVE_BUILD_BASE=origin/main pxt buildtarget
```

## Agent Notes

### Detection and validation

- Compare the selected base with `HEAD`; uncommitted changes are not included.
- Disable rename detection so renaming or deleting a build file still triggers the bypass.
- Missing or invalid comparison bases fail the command rather than skipping validation.
- The bypass does not change ordinary `pxt build` or `pxt deploy`, accept request-supplied
  build scripts, or disable non-native compiler diagnostics.
