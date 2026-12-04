# Istanbul coverage

[Coverage Tools](../coverage-tools/) uses this private library to merge and summarize coverage maps. Its source and five upstream tests come from [Vitest's Istanbul fork v2.1.1](https://github.com/vitest-dev/istanbuljs/tree/f78a50679cacc2d45f262038722dac215b419180/packages/istanbul-lib-coverage). Retain the [license and notices](LICENSE).

During a sync, preserve the [local function-merge regression](test/function-merge.test.ts), explicit ESM import extensions and coverage-summary assertion checks. The [workspace scripts](package.json) and [Vitest config](vitest.config.ts) replace upstream's test and build wrappers.
