# [1.11.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.8...v1.11.0) (2026-12-04)


### Bug Fixes

* **auth:** bind legacy credentials to their stored token's account ([8abe08b](https://github.com/kty1965/akiflow-toolkit/commit/8abe08b43ff1287eaa3e7cb6edc5d563b24fa2eb))
* **auth:** bind stored refreshes and key in-flight refreshes by token ([7fa4e28](https://github.com/kty1965/akiflow-toolkit/commit/7fa4e28ce7fc828491f5a71a46d471990af713aa))
* **auth:** keep automatic recovery on the account af is logged in to ([524da5b](https://github.com/kty1965/akiflow-toolkit/commit/524da5b85fc166cc9df1e62827233e9f1e0330dd))
* **auth:** never let a headless caller pick the account ([05361c8](https://github.com/kty1965/akiflow-toolkit/commit/05361c8e55c6a0b04089a274f69c0a0e6d351fc6))
* **auth:** take cdp login tokens only from akiflow https origins ([64dae89](https://github.com/kty1965/akiflow-toolkit/commit/64dae8937875559f055b38d512ad60206ed7e182))
* **browser:** scan indexeddb files for jwts in linear time ([1c04609](https://github.com/kty1965/akiflow-toolkit/commit/1c046095e4e0ea708c4c34cc0de67b7204e78054))
* **cdp:** accept a login token only from the web app's own requests ([edceb82](https://github.com/kty1965/akiflow-toolkit/commit/edceb82fd05b4fca8b13c7f79696e030c6b3f7f3)), closes [#128](https://github.com/kty1965/akiflow-toolkit/issues/128)
* **mcp:** cap the challenge body while reading it ([1f23847](https://github.com/kty1965/akiflow-toolkit/commit/1f23847632c39bd03e5280302ae1a291c10ad224))
* **mcp:** keep server priority and bracket text from forging result tags ([51ea2a2](https://github.com/kty1965/akiflow-toolkit/commit/51ea2a20caefc6775b20976c5177d66251ea7adc))
* **mcp:** quote multi-line third-party text in tool results ([95b1237](https://github.com/kty1965/akiflow-toolkit/commit/95b1237b50dad30d1bffc92c5e7e20af8f4b5a5a)), closes [#123](https://github.com/kty1965/akiflow-toolkit/issues/123)
* **mcp:** run the http server's idle timeout on the pre-auth tier ([f32fe0b](https://github.com/kty1965/akiflow-toolkit/commit/f32fe0bf87046871bf2a4591c838ca41ccadcab1))
* **mcp:** time out connections that have not shown a credential ([86c52db](https://github.com/kty1965/akiflow-toolkit/commit/86c52dba47efa385063d9740bd9a800a155d9205))
* **package:** require bun 1.4, the line the security bounds are tested on ([20b4e29](https://github.com/kty1965/akiflow-toolkit/commit/20b4e2907c70f31f8f8e7e5f9c0bbe75a9d95c7f))
* **release:** keep compiled binaries out of the npm package ([3effe20](https://github.com/kty1965/akiflow-toolkit/commit/3effe205012685d021ab8f5712e51c51bc2e1d85))


### Features

* **auth:** ask before a login switches the akiflow account ([8199c74](https://github.com/kty1965/akiflow-toolkit/commit/8199c74e1e48dbc2d093bb63014225ae1ff2d3e2))

## [1.10.8](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.7...v1.10.8) (2026-12-03)


### Bug Fixes

* **mcp:** verify the http server before claude code sends a credential ([3a83604](https://github.com/kty1965/akiflow-toolkit/commit/3a836044384155195425eb12ecbecb9bdadfa3a0))

## [1.10.7](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.6...v1.10.7) (2026-12-03)


### Bug Fixes

* **auth:** drive the cdp login over a pipe ([235755e](https://github.com/kty1965/akiflow-toolkit/commit/235755e025243d6cc5cc4850a4d34e74229ab42f))

## [1.10.6](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.5...v1.10.6) (2026-12-03)


### Bug Fixes

* **auth:** harden token intake and probe base url ([e031e23](https://github.com/kty1965/akiflow-toolkit/commit/e031e235d2f846487d32a9d07f88417620267d13))

## [1.10.5](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.4...v1.10.5) (2026-12-03)


### Bug Fixes

* **output:** sanitize third-party text ([bbaf3e5](https://github.com/kty1965/akiflow-toolkit/commit/bbaf3e5faece94578190676910af37a39136c4d2))

## [1.10.4](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.3...v1.10.4) (2026-12-03)


### Bug Fixes

* **api:** harden request ids, guards and retries ([f45532d](https://github.com/kty1965/akiflow-toolkit/commit/f45532db62036b817415074fa84f2a790177d66c))

## [1.10.3](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.2...v1.10.3) (2026-12-03)


### Bug Fixes

* **cli:** ignore bun config from the working directory ([449b9a4](https://github.com/kty1965/akiflow-toolkit/commit/449b9a4a484964c0ef84e1e4d5b93145daab911c))

## [1.10.2](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.1...v1.10.2) (2026-12-03)


### Bug Fixes

* **cli:** only enter mcp mode when --mcp leads the command line ([145977b](https://github.com/kty1965/akiflow-toolkit/commit/145977ba11a588c20594248b36891abd8ed09638))

## [1.10.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.10.0...v1.10.1) (2026-12-03)


### Bug Fixes

* **cli:** redact the bearer token in the setup overwrite prompt ([9c0c130](https://github.com/kty1965/akiflow-toolkit/commit/9c0c13030e1a42a9c710ca745e0e25468747086a))

# [1.10.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.9.0...v1.10.0) (2026-12-03)


### Bug Fixes

* **cli:** show the macos background item as akiflow-mcp ([211af87](https://github.com/kty1965/akiflow-toolkit/commit/211af8758d826de8dcdb8a0037ff2ed952f73e5e))


### Features

* **cli:** add af service to run the http mcp server ([8b030d0](https://github.com/kty1965/akiflow-toolkit/commit/8b030d033345303596bc0e3d74dc954158ebd43d))

# [1.9.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.8.2...v1.9.0) (2026-11-30)


### Features

* **cli:** add description, link, json to af add ([9c2e458](https://github.com/kty1965/akiflow-toolkit/commit/9c2e45869a9935e03a5eaf171f9aac8bfb802a40))

## [1.8.2](https://github.com/kty1965/akiflow-toolkit/compare/v1.8.1...v1.8.2) (2026-11-19)


### Bug Fixes

* **tasks:** store the subtask parent in data.super_task_id ([e839683](https://github.com/kty1965/akiflow-toolkit/commit/e8396839d9b5639b7385949eb713c1858a294a71))

## [1.8.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.8.0...v1.8.1) (2026-11-19)


### Bug Fixes

* **auth:** cap cdp page reattaches with a short backoff ([711bab8](https://github.com/kty1965/akiflow-toolkit/commit/711bab860e975b6264d0e1c5d1e0a51962fbd586))
* **auth:** look for safari cookies in the sandboxed container first ([b8897bd](https://github.com/kty1965/akiflow-toolkit/commit/b8897bd6e518adf96590c958d963bf28fa1ae5a9))
* **auth:** read cdp login token from the web app's indexeddb ([2e8b4c2](https://github.com/kty1965/akiflow-toolkit/commit/2e8b4c2c044006f0f87e463c3f23878288ebd423))
* **auth:** surface cdp login failure at warn level ([7f7dbce](https://github.com/kty1965/akiflow-toolkit/commit/7f7dbce6cad0dcbc2448c77749531c8eba941781))

# [1.8.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.7.0...v1.8.0) (2026-11-09)


### Bug Fixes

* **tasks:** keep status in step with the task's date ([976f3b1](https://github.com/kty1965/akiflow-toolkit/commit/976f3b1f496041b4071d38739d5d2c298fc77b12))
* **tasks:** match the app's inbox and hide trashed tasks ([71e5c40](https://github.com/kty1965/akiflow-toolkit/commit/71e5c40386070a92cd5c32f1ab6b6071f41bf7c8))
* **tasks:** stop moving completed tasks back to the inbox ([38efafb](https://github.com/kty1965/akiflow-toolkit/commit/38efafbf82e7a9243282deb1ea72dac81d2920ed))


### Features

* **tasks:** add someday and planned filters ([b3ac91f](https://github.com/kty1965/akiflow-toolkit/commit/b3ac91f4457c97ea1cf11e06feda1638bed65950))

# [1.7.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.6.1...v1.7.0) (2026-09-30)


### Bug Fixes

* **auth:** refresh expired access token before falling back to browser readers ([ddbada7](https://github.com/kty1965/akiflow-toolkit/commit/ddbada7082373e56c37ed3e2d9cac3c005f81270))
* **setup:** keep the claude config owner-only once it holds the http token ([b18524e](https://github.com/kty1965/akiflow-toolkit/commit/b18524ec06c313a4081ae0cc7932b65441812968))


### Features

* **auth:** refresh access token proactively before it expires ([13fbca7](https://github.com/kty1965/akiflow-toolkit/commit/13fbca7ec33abe93fa7def7f653cbb8892088f76))
* **auth:** serialize token refresh across processes with auth.json.lock ([21f509d](https://github.com/kty1965/akiflow-toolkit/commit/21f509dad4622450f924ed9a76912b8d5ad1467e))
* **mcp:** keep auth alive while the mcp server is idle ([f554e62](https://github.com/kty1965/akiflow-toolkit/commit/f554e62e7d1e844054bf66efb64335e4d8d48a14))
* **mcp:** serve MCP over streamable http with af --mcp --http ([9f45e53](https://github.com/kty1965/akiflow-toolkit/commit/9f45e5387d6433e9e321a18c4da5ad7a5391fcb2))
* **setup:** register the shared http server with af setup claude-code --http ([2a40752](https://github.com/kty1965/akiflow-toolkit/commit/2a4075290ffacbc343000616c103fe261987bc05))

## [1.6.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.6.0...v1.6.1) (2026-08-31)


### Bug Fixes

* **events): client-side date filter + feat(tasks:** links field ([#94](https://github.com/kty1965/akiflow-toolkit/issues/94)) ([153bb2b](https://github.com/kty1965/akiflow-toolkit/commit/153bb2b3969088806490df01031f888b08148d35)), closes [#86](https://github.com/kty1965/akiflow-toolkit/issues/86) [#86](https://github.com/kty1965/akiflow-toolkit/issues/86)

# [1.6.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.5.0...v1.6.0) (2026-08-23)


### Bug Fixes

* **ci:** pin bun-version to 1.3.11 to fix frozen-lockfile failures ([44d1eee](https://github.com/kty1965/akiflow-toolkit/commit/44d1eee1eb65b641b418d437d7c02f5c511de0b0))


### Features

* **mcp:** add task deadline field (create_task/update_task) ([66afdbe](https://github.com/kty1965/akiflow-toolkit/commit/66afdbee0aa1c2e7739579e5ced6987b8bc3937c))
* **mcp:** add Time Slot tools (get/create/update/delete) ([220fbd9](https://github.com/kty1965/akiflow-toolkit/commit/220fbd9e84748f7c8768f05e60466157458029c7))
* **mcp:** add update_event tool and task tag assignment ([f228a02](https://github.com/kty1965/akiflow-toolkit/commit/f228a024aa6623bfffefba71be7d5de2732f6a89)), closes [#87](https://github.com/kty1965/akiflow-toolkit/issues/87)
* **mcp:** allow create_task to set parent in one call ([4358e27](https://github.com/kty1965/akiflow-toolkit/commit/4358e27520ba1caeedb716445c51a61cc7e30857))

# [1.5.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.4.1...v1.5.0) (2026-08-16)


### Bug Fixes

* **mcp:** map raw label/tag `title` field to domain `name` ([8bd6724](https://github.com/kty1965/akiflow-toolkit/commit/8bd6724a77f2f8e346c3c7228a7b58e2b248caa5))
* **tasks:** stop sending an invalid status on uncomplete_task ([02ec389](https://github.com/kty1965/akiflow-toolkit/commit/02ec3890ab2d1ad7d80cf49095d5344583f37170))


### Features

* **mcp:** add calendar event creation and meeting assistant tools ([04b442c](https://github.com/kty1965/akiflow-toolkit/commit/04b442caf6983ee1d426629addb8cfb14ce221bc))
* **mcp:** add delete_event tool for canceling calendar events ([5dd3749](https://github.com/kty1965/akiflow-toolkit/commit/5dd374920f237bc1035a2e5bb9099f732441b603))

## [1.4.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.4.0...v1.4.1) (2026-08-15)


### Bug Fixes

* **auth:** attach CDP network capture to the page target, not the browser session ([49b5c17](https://github.com/kty1965/akiflow-toolkit/commit/49b5c17dc9c3a3db19926de12d61cafd62c6518e)), closes [#79](https://github.com/kty1965/akiflow-toolkit/issues/79)
* **auth:** broaden CDP login token capture beyond hardcoded URL patterns ([527619c](https://github.com/kty1965/akiflow-toolkit/commit/527619c81c1e9af6e35727cf9062219bf46f31a0)), closes [#79](https://github.com/kty1965/akiflow-toolkit/issues/79)

# [1.4.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.3.0...v1.4.0) (2026-08-11)


### Features

* **tasks:** add uncomplete and restore actions ([89b02bb](https://github.com/kty1965/akiflow-toolkit/commit/89b02bbff156495bc9dac793f505cce066dacd65))

# [1.3.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.2.1...v1.3.0) (2026-08-11)


### Features

* **auth:** wire CdpBrowserLogin into AuthService (TASK-19) ([b3701f4](https://github.com/kty1965/akiflow-toolkit/commit/b3701f45f5003b58e35cdd53bd811e08da860388))
* **tasks:** add share, unshare, and duplicate actions ([b803a50](https://github.com/kty1965/akiflow-toolkit/commit/b803a509673bf83e45e014969f3a8f8b5ec8bcf1))
* **tasks:** expose description, priority, duration, and project on task edit ([07aef66](https://github.com/kty1965/akiflow-toolkit/commit/07aef667b5b1f50a89515aa17a53b49ff8bbfbf5))
* **tasks:** expose parent (subtask) and position (reorder) on task edit ([56497d0](https://github.com/kty1965/akiflow-toolkit/commit/56497d0fed39c2938e4788c2b858606ed2109ca1))

## [1.2.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.2.0...v1.2.1) (2026-08-11)


### Bug Fixes

* **core:** map duration and projectId in updateTask payload ([a1db333](https://github.com/kty1965/akiflow-toolkit/commit/a1db33363ddeaa2a23035b6f4878080b2109d0ce))

# [1.2.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.1.1...v1.2.0) (2026-04-28)


### Bug Fixes

* **mcp:** harden get_task against missing labels/tags and zero-rounded duration ([173583a](https://github.com/kty1965/akiflow-toolkit/commit/173583a60482758500030bc477b781428843f7be))


### Features

* **mcp:** expose task notes via get_task and includeNotes flag ([4712857](https://github.com/kty1965/akiflow-toolkit/commit/4712857ff876c4046805aa7ecc45f87f78bfeb1f))
* **mcp:** expose task notes via get_task and includeNotes flag ([#58](https://github.com/kty1965/akiflow-toolkit/issues/58)) ([15c4452](https://github.com/kty1965/akiflow-toolkit/commit/15c44527ba7b443dbcd32ae9919182e4b8d082eb))

## [1.1.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.1.0...v1.1.1) (2026-04-20)


### Bug Fixes

* **deps:** scope zod override to mcp-sdk transitive only ([#53](https://github.com/kty1965/akiflow-toolkit/issues/53)) ([5948a35](https://github.com/kty1965/akiflow-toolkit/commit/5948a35653251f3e73a44fd8688aa1768953171c))

# [1.1.0](https://github.com/kty1965/akiflow-toolkit/compare/v1.0.5...v1.1.0) (2026-04-20)


### Features

* **deps:** migrate to zod v4 via overrides dedup ([#52](https://github.com/kty1965/akiflow-toolkit/issues/52)) ([41c44bb](https://github.com/kty1965/akiflow-toolkit/commit/41c44bb6fdae81ee5f06be5867cc965b2e10e644))

## [1.0.5](https://github.com/kty1965/akiflow-toolkit/compare/v1.0.4...v1.0.5) (2026-04-19)


### Bug Fixes

* **runtime:** switch to bun-only distribution ([#50](https://github.com/kty1965/akiflow-toolkit/issues/50)) ([74fcf28](https://github.com/kty1965/akiflow-toolkit/commit/74fcf286070c19a75f293858ef9ee2f131854297))

## [1.0.4](https://github.com/kty1965/akiflow-toolkit/compare/v1.0.3...v1.0.4) (2026-04-19)


### Bug Fixes

* **release:** revert oidc trusted publishing ([#49](https://github.com/kty1965/akiflow-toolkit/issues/49)) ([db6f4ae](https://github.com/kty1965/akiflow-toolkit/commit/db6f4ae9edbe4097335ec1bc41a3f8479c2c0cca))
* **release:** switch to npm OIDC trusted publishing ([#48](https://github.com/kty1965/akiflow-toolkit/issues/48)) ([39eac79](https://github.com/kty1965/akiflow-toolkit/commit/39eac79d3651c703de8dace8bcdb398fe45f01d4))

## [1.0.3](https://github.com/kty1965/akiflow-toolkit/compare/v1.0.2...v1.0.3) (2026-04-19)


### Bug Fixes

* **release:** trigger v1.0.3 publish after npm 2fa adjustment ([#47](https://github.com/kty1965/akiflow-toolkit/issues/47)) ([502dd81](https://github.com/kty1965/akiflow-toolkit/commit/502dd811aaa648c02dae0f1a3494eb9d06c182c4))

## [1.0.2](https://github.com/kty1965/akiflow-toolkit/compare/v1.0.1...v1.0.2) (2026-04-19)


### Bug Fixes

* **release:** republish to npm after token scope correction ([#46](https://github.com/kty1965/akiflow-toolkit/issues/46)) ([c28d100](https://github.com/kty1965/akiflow-toolkit/commit/c28d100e2c97ba00c0831dc14e650defce845878))

## [1.0.1](https://github.com/kty1965/akiflow-toolkit/compare/v1.0.0...v1.0.1) (2026-04-19)


### Bug Fixes

* **release:** normalize repository url for semantic-release github plugin ([#44](https://github.com/kty1965/akiflow-toolkit/issues/44)) ([7a0e5e3](https://github.com/kty1965/akiflow-toolkit/commit/7a0e5e33a982ad38c8a3b230e8c3d317a987945f))

# 1.0.0 (2026-04-19)


### Bug Fixes

* add tsc pre-commit hook, refresh mutex, and cache-integrated sync ([#30](https://github.com/kty1965/akiflow-toolkit/issues/30)) ([d7acf1b](https://github.com/kty1965/akiflow-toolkit/commit/d7acf1b3e0c02700a46a4479b254c45592c7d0ad))
* **ci:** sync bun.lock with commitlint/cli@20 and switch dependabot to bun ecosystem ([#31](https://github.com/kty1965/akiflow-toolkit/issues/31)) ([4e82f6f](https://github.com/kty1965/akiflow-toolkit/commit/4e82f6f22f6f943cbd86070d56ed3807351c9c02)), closes [#18](https://github.com/kty1965/akiflow-toolkit/issues/18)
* **publish:** make first npm publish actually runnable ([#43](https://github.com/kty1965/akiflow-toolkit/issues/43)) ([802cd71](https://github.com/kty1965/akiflow-toolkit/commit/802cd71cda3fbd5cd58c1cb23a7c1b584a27edbf)), closes [#1](https://github.com/kty1965/akiflow-toolkit/issues/1) [#2](https://github.com/kty1965/akiflow-toolkit/issues/2)


### Features

* **api:** add HTTP adapter and CQRS TaskQuery/TaskCommand services ([#7](https://github.com/kty1965/akiflow-toolkit/issues/7)) ([225c45b](https://github.com/kty1965/akiflow-toolkit/commit/225c45b7994017c38e1f6efc58db62ca833d6150))
* **auth:** add 3-tier recovery integration and Safari cookie parser ([#26](https://github.com/kty1965/akiflow-toolkit/issues/26)) ([b7142d9](https://github.com/kty1965/akiflow-toolkit/commit/b7142d99a675561c5af44f9185cd4e0ff727ec9f))
* **auth:** add AuthService with 4-tier hierarchical orchestration ([#5](https://github.com/kty1965/akiflow-toolkit/issues/5)) ([c3f5109](https://github.com/kty1965/akiflow-toolkit/commit/c3f5109af5be0235c8c45d0eb71e0ef457c900e8))
* **auth:** add browser token extraction (IndexedDB + Chrome cookies) ([#4](https://github.com/kty1965/akiflow-toolkit/issues/4)) ([11e0749](https://github.com/kty1965/akiflow-toolkit/commit/11e0749898c571828cdd4c5f3038823c1421e1b1))
* **auth:** add CDP-based browser login (Tier 3) ([#13](https://github.com/kty1965/akiflow-toolkit/issues/13)) ([d905221](https://github.com/kty1965/akiflow-toolkit/commit/d905221112c20a9c9d8b6ded444011fa7a1c92e3))
* **auth:** add token refresh with retry and rotation detection ([#3](https://github.com/kty1965/akiflow-toolkit/issues/3)) ([ec7295a](https://github.com/kty1965/akiflow-toolkit/commit/ec7295ae11b69464f534bedef96022806c3b0995))
* **auth:** add XDG credential storage adapter ([#2](https://github.com/kty1965/akiflow-toolkit/issues/2)) ([ccd9b96](https://github.com/kty1965/akiflow-toolkit/commit/ccd9b96aeb9aeca8da22d820e34b5e6a389adb50))
* **cache:** add local sync cache with pending queue and short ID mapping ([#10](https://github.com/kty1965/akiflow-toolkit/issues/10)) ([94f9d11](https://github.com/kty1965/akiflow-toolkit/commit/94f9d11889d2dc89f195b8abd6cdeddf6ed59cf6))
* **cli:** add add/ls/do/cache commands ([#12](https://github.com/kty1965/akiflow-toolkit/issues/12)) ([4b4f173](https://github.com/kty1965/akiflow-toolkit/commit/4b4f173e42a2cd053d0ea37d0b9e6bf6a7e8cdf7))
* **cli:** add entry point, composition root, and auth commands ([#8](https://github.com/kty1965/akiflow-toolkit/issues/8)) ([6caf50e](https://github.com/kty1965/akiflow-toolkit/commit/6caf50e6ab10f96d32bd65d15781360559d1a18c))
* **cli:** add project, cal, and block commands ([#24](https://github.com/kty1965/akiflow-toolkit/issues/24)) ([ebed103](https://github.com/kty1965/akiflow-toolkit/commit/ebed103af00d76b0d3575339ae73cdaba028f338))
* **cli:** add setup command for Claude Code/Cursor/Claude Desktop ([#11](https://github.com/kty1965/akiflow-toolkit/issues/11)) ([824f847](https://github.com/kty1965/akiflow-toolkit/commit/824f8474ee4805e823ee27ae5234964baa66548d))
* **cli:** add shell completion generator (bash/zsh/fish) ([#23](https://github.com/kty1965/akiflow-toolkit/issues/23)) ([68833db](https://github.com/kty1965/akiflow-toolkit/commit/68833db80551d4540a04321ed96299dff6d94318)), closes [#compdef](https://github.com/kty1965/akiflow-toolkit/issues/compdef)
* **cli:** add task edit/move/plan/snooze/delete subcommands ([#25](https://github.com/kty1965/akiflow-toolkit/issues/25)) ([4fed4ad](https://github.com/kty1965/akiflow-toolkit/commit/4fed4adec9d35ef5f04226e066aba0af20e0c594))
* **core:** add type definitions, error hierarchy, and port interfaces ([#1](https://github.com/kty1965/akiflow-toolkit/issues/1)) ([0029f5d](https://github.com/kty1965/akiflow-toolkit/commit/0029f5d3f07742dbaef77160b000083128294d9b))
* **mcp:** add calendar, organize, and auth_status tools ([#14](https://github.com/kty1965/akiflow-toolkit/issues/14)) ([105c528](https://github.com/kty1965/akiflow-toolkit/commit/105c528d650449648259a60040f7807e1329b0c6))
* **mcp:** add MCP server core with stdio transport ([#9](https://github.com/kty1965/akiflow-toolkit/issues/9)) ([c403773](https://github.com/kty1965/akiflow-toolkit/commit/c40377321c2ec99c1765112da0a9b77ea59e0d27))
* **mcp:** add task tools (get/search/create/update/complete/schedule/unschedule) ([#15](https://github.com/kty1965/akiflow-toolkit/issues/15)) ([b2b0941](https://github.com/kty1965/akiflow-toolkit/commit/b2b0941c2cfb1abc111173a25dffceeea581df6e))
* setup Bun + TypeScript project scaffold with release tooling ([6213dd2](https://github.com/kty1965/akiflow-toolkit/commit/6213dd21fc41df72a1643a95969aff9c05b2a847))
