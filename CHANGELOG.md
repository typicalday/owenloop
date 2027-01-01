# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.94](https://github.com/typicalday/owenloop/compare/v0.5.93...v0.5.94) (2027-01-01)


### Features

* **coordination:** add sources list and claim destination inspection ([#523](https://github.com/typicalday/owenloop/issues/523)) ([867d439](https://github.com/typicalday/owenloop/commit/867d439187c74de4ccbdacb9395cec216b270ff3))

## [0.5.93](https://github.com/typicalday/owenloop/compare/v0.5.92...v0.5.93) (2026-12-31)


### Features

* **calls:** add deterministic field projection for calls and callsInterface step inputs ([#521](https://github.com/typicalday/owenloop/issues/521)) ([59eaf3f](https://github.com/typicalday/owenloop/commit/59eaf3f380d087505e74301e244326f8a960260a))

## [0.5.92](https://github.com/typicalday/owenloop/compare/v0.5.91...v0.5.92) (2026-12-31)


### Bug Fixes

* **work:** prevent host reconciler control-token lockout and add self-healing ([#519](https://github.com/typicalday/owenloop/issues/519)) ([c189558](https://github.com/typicalday/owenloop/commit/c18955848d31f80bbd88281641f6bdf4a8e0ab31))

## [0.5.91](https://github.com/typicalday/owenloop/compare/v0.5.90...v0.5.91) (2026-12-31)


### Features

* **hub,cli:** add generalized Hub coordination client, CLI, tests, and editorial example ([#517](https://github.com/typicalday/owenloop/issues/517)) ([57edaa6](https://github.com/typicalday/owenloop/commit/57edaa61a5c16a810ce21bd60db3bf23d12d95b7))

## [0.5.90](https://github.com/typicalday/owenloop/compare/v0.5.89...v0.5.90) (2026-12-28)


### Features

* **crypto,cli:** replace PR approvals with generic owenloop-attestation.v1 ([#515](https://github.com/typicalday/owenloop/issues/515)) ([103a8db](https://github.com/typicalday/owenloop/commit/103a8db8c1bcd1763aca173b9ac1bb7c4ca22ccc))

## [0.5.89](https://github.com/typicalday/owenloop/compare/v0.5.88...v0.5.89) (2026-12-28)


### Features

* **cli,hub,docs:** add --no-keychain flag to login/mcp and document Cloud MCP for sandboxed hosts ([#514](https://github.com/typicalday/owenloop/issues/514)) ([93930c9](https://github.com/typicalday/owenloop/commit/93930c940e426bceb0f48d2088998e5cbbd77691))


### Bug Fixes

* **hub,mcp:** distinguish sandbox-blocked macOS Keychain access from missing credentials ([#512](https://github.com/typicalday/owenloop/issues/512)) ([923e1fa](https://github.com/typicalday/owenloop/commit/923e1fa5c946ce2b6d7fd1574fa863bd6b7c7f4c))

## [0.5.88](https://github.com/typicalday/owenloop/compare/v0.5.87...v0.5.88) (2026-12-27)


### Features

* **collection:** implement fail-closed reserve-before-sign dual-entry collection producer proofs ([#511](https://github.com/typicalday/owenloop/issues/511)) ([d43fa61](https://github.com/typicalday/owenloop/commit/d43fa61f7f4bb12d050031730b21fcc473c21bb4))
* **operations:** align Q2b ops-evidence/v1 adapter and tests with Hub schema ([#509](https://github.com/typicalday/owenloop/issues/509)) ([ea50fd0](https://github.com/typicalday/owenloop/commit/ea50fd0d8db4721629c233de9fb2c6674dd68219))

## [0.5.87](https://github.com/typicalday/owenloop/compare/v0.5.86...v0.5.87) (2026-12-27)


### Features

* **operations:** add K04 operator CLI plan/apply/rollback and Host resource bindings ([#506](https://github.com/typicalday/owenloop/issues/506)) ([fa0ae37](https://github.com/typicalday/owenloop/commit/fa0ae3760aa4e188f70394c68b4bfde6fcfb1f44))
* **operations:** add operations/v1 descriptor, lock resolver, and read-only CLI ([#504](https://github.com/typicalday/owenloop/issues/504)) ([4b60fe2](https://github.com/typicalday/owenloop/commit/4b60fe2456e56d85d14cc8fd628b599c91d29780))
* **operations:** add Q2b local CLI compatibility harness and ops-evidence/v1 test suite ([#508](https://github.com/typicalday/owenloop/issues/508)) ([f105628](https://github.com/typicalday/owenloop/commit/f105628be5a242d6b76bbea6623b1fd6be249d99))
* **operations:** wire Operations v2 T05 end-to-end Host enforcement and fencing ([#507](https://github.com/typicalday/owenloop/issues/507)) ([b3a6deb](https://github.com/typicalday/owenloop/commit/b3a6deb3eb4f67da668c467c7e14b7dfd18103cd))

## [0.5.86](https://github.com/typicalday/owenloop/compare/v0.5.85...v0.5.86) (2026-12-23)


### Bug Fixes

* **work:** resume live sessions on upstream consumedFingerprint changes ([#502](https://github.com/typicalday/owenloop/issues/502)) ([565da3b](https://github.com/typicalday/owenloop/commit/565da3ba28c132e71a8d6cf4274ab01efd7b46e5))

## [0.5.85](https://github.com/typicalday/owenloop/compare/v0.5.84...v0.5.85) (2026-12-23)


### Bug Fixes

* **work:** improve LaunchAgent scheduling, hold --mcp schema checks, session preservation, quota gating, and e2e test timeouts ([#500](https://github.com/typicalday/owenloop/issues/500)) ([798fab9](https://github.com/typicalday/owenloop/commit/798fab9f62e50e1629c982c2602008cebb31f9ca))

## [0.5.84](https://github.com/typicalday/owenloop/compare/v0.5.83...v0.5.84) (2026-12-23)


### Bug Fixes

* **work:** harden quota burn-down, shift brake suppression, ACP idle watchdog, host discovery, and launchd SHELL ([#498](https://github.com/typicalday/owenloop/issues/498)) ([d9b6413](https://github.com/typicalday/owenloop/commit/d9b6413b830035e3dee5deb1af93061112ecb87b))

## [0.5.83](https://github.com/typicalday/owenloop/compare/v0.5.82...v0.5.83) (2026-12-23)


### Features

* **mcp:** expose 13 managed host, shift, alias, access, and shift preset tools ([#495](https://github.com/typicalday/owenloop/issues/495)) ([e31fdaf](https://github.com/typicalday/owenloop/commit/e31fdaf48d7978aa8e61d50f601560d720a60e10))

## [0.5.82](https://github.com/typicalday/owenloop/compare/v0.5.81...v0.5.82) (2026-12-22)


### Features

* **work:** enable opt-in local allowCommandLane and managed worker cwd ([#493](https://github.com/typicalday/owenloop/issues/493)) ([47b7651](https://github.com/typicalday/owenloop/commit/47b76518004f0d9a058e113cadc582470f3df308))

## [0.5.81](https://github.com/typicalday/owenloop/compare/v0.5.80...v0.5.81) (2026-12-22)


### Features

* **work,cli:** unify machine host daemon with install/uninstall, delegated shift CLI, runtime gh auth, and allowedScopes envelope ([#491](https://github.com/typicalday/owenloop/issues/491)) ([3e876e2](https://github.com/typicalday/owenloop/commit/3e876e213a012cad4d02a34275fdabded1f5bc4b))

## [0.5.80](https://github.com/typicalday/owenloop/compare/v0.5.79...v0.5.80) (2026-12-20)


### Bug Fixes

* **work:** suppress ambient [mcp_servers] user-config entries on Codex worker threads ([#489](https://github.com/typicalday/owenloop/issues/489)) ([74b3020](https://github.com/typicalday/owenloop/commit/74b3020ef4b49a0161a5ffd8c611f060ba8865c1))

## [0.5.79](https://github.com/typicalday/owenloop/compare/v0.5.78...v0.5.79) (2026-12-20)


### Bug Fixes

* **shift,cli:** retry transient ECONNRESET in startup-lock probe; add capability bind/unbind --scope ([#488](https://github.com/typicalday/owenloop/issues/488)) ([f6c59bc](https://github.com/typicalday/owenloop/commit/f6c59bcef8e71673b102df8c3aa60c08375f3ce8))
* **test:** capture OWENLOOP_COMMAND_SANDBOX before beforeEach strips env in shift-logs.test.ts ([2185e6a](https://github.com/typicalday/owenloop/commit/2185e6a46551b39458885aa7773b95d3b8e3162f))
* **test:** capture OWENLOOP_COMMAND_SANDBOX before env strip in shift-logs.test.ts ([#486](https://github.com/typicalday/owenloop/issues/486)) ([2185e6a](https://github.com/typicalday/owenloop/commit/2185e6a46551b39458885aa7773b95d3b8e3162f))

## [0.5.78](https://github.com/typicalday/owenloop/compare/v0.5.77...v0.5.78) (2026-12-19)


### Features

* **shift,hold,cli:** add --scope filtering, worker_kinds metering, shift logs fixes, SQLite warning filter, and hold retry fix ([#484](https://github.com/typicalday/owenloop/issues/484)) ([364a68b](https://github.com/typicalday/owenloop/commit/364a68b8032db8104ce0ca7303533f89198c19e6))

## [0.5.77](https://github.com/typicalday/owenloop/compare/v0.5.76...v0.5.77) (2026-12-19)


### Performance Improvements

* **shift,host:** wake immediately on clean child exit, align default cap to 5, throttle host no-op cursor bumps ([#482](https://github.com/typicalday/owenloop/issues/482)) ([e574616](https://github.com/typicalday/owenloop/commit/e5746161ae3862d45884bb6d389a8afc892f7f35))

## [0.5.76](https://github.com/typicalday/owenloop/compare/v0.5.75...v0.5.76) (2026-12-18)


### Bug Fixes

* **shift,acp:** release unverified claims with cooldown, raise prompt timeout, fix DriftAlpha test cleanup ([#480](https://github.com/typicalday/owenloop/issues/480)) ([8d18b7a](https://github.com/typicalday/owenloop/commit/8d18b7aa49587278d61110d7948eef68af95c4c2))

## [0.5.75](https://github.com/typicalday/owenloop/compare/v0.5.74...v0.5.75) (2026-12-18)


### Features

* **crypto:** add signed human PR approval DSSE contract and CLI commands ([#478](https://github.com/typicalday/owenloop/issues/478)) ([309b17a](https://github.com/typicalday/owenloop/commit/309b17a1e4182894ef3e47e45446141b4ad6e7f3))

## [0.5.74](https://github.com/typicalday/owenloop/compare/v0.5.73...v0.5.74) (2026-12-18)


### Features

* add step and judge title/description metadata and fix host cliVersion ([#475](https://github.com/typicalday/owenloop/issues/475)) ([49872d1](https://github.com/typicalday/owenloop/commit/49872d1ebc13d9a9c62fd691995cf7b54c28c4cc))

## [0.5.73](https://github.com/typicalday/owenloop/compare/v0.5.72...v0.5.73) (2026-12-18)


### Features

* **host:** add standing host supervisor with policy ceiling and pinning ([#472](https://github.com/typicalday/owenloop/issues/472)) ([870e05a](https://github.com/typicalday/owenloop/commit/870e05a05b0b3b2625d539b75be5363353e0ff68))


### Bug Fixes

* **dev:** bootstrap node_modules in .dev/checks.sh for isolated checkouts ([#467](https://github.com/typicalday/owenloop/issues/467)) ([50cbf79](https://github.com/typicalday/owenloop/commit/50cbf79bc833a04a85b2368b18ee1ec3fd792d69))
* **host:** harden standing host security ceilings and audit findings ([#473](https://github.com/typicalday/owenloop/issues/473)) ([91e8e06](https://github.com/typicalday/owenloop/commit/91e8e06fff9655c80646141660ed7f6b8014e93a))

## [0.5.72](https://github.com/typicalday/owenloop/compare/v0.5.71...v0.5.72) (2026-12-17)


### Features

* **cli:** add owenloop attention --hub command ([#465](https://github.com/typicalday/owenloop/issues/465)) ([06b8366](https://github.com/typicalday/owenloop/commit/06b83665318474ad76c82d73f5c6153ff84b9aca))

## [0.5.71](https://github.com/typicalday/owenloop/compare/v0.5.70...v0.5.71) (2026-12-16)


### Features

* **observability:** live command streaming, shift logs CLI, timestamped logs, telemetry piggyback, and MCP diagnostics ([#463](https://github.com/typicalday/owenloop/issues/463)) ([8bb073a](https://github.com/typicalday/owenloop/commit/8bb073a978674a232bd20ae924993626560fd880))

## [0.5.70](https://github.com/typicalday/owenloop/compare/v0.5.69...v0.5.70) (2026-12-16)


### Bug Fixes

* **shift,doctor:** include step on reaped events and resolve hub-roster cache origin/account ([#461](https://github.com/typicalday/owenloop/issues/461)) ([53b35b3](https://github.com/typicalday/owenloop/commit/53b35b3571ffc046f91e55d9e8c2c3f0b96ef59d))

## [0.5.69](https://github.com/typicalday/owenloop/compare/v0.5.68...v0.5.69) (2026-12-15)


### Bug Fixes

* **work:** add ACP inactivity watchdog to abort hung sessions ([#459](https://github.com/typicalday/owenloop/issues/459)) ([b96ca32](https://github.com/typicalday/owenloop/commit/b96ca32e3b4b56cdfc79d07abf6fa0dd3a4205b6))
* **work:** add ACP inactivity watchdog to abort hung sessions instead of heartbeating forever ([b96ca32](https://github.com/typicalday/owenloop/commit/b96ca32e3b4b56cdfc79d07abf6fa0dd3a4205b6))

## [0.5.68](https://github.com/typicalday/owenloop/compare/v0.5.67...v0.5.68) (2026-12-15)


### Bug Fixes

* **work,shift,mcp:** harden auth-error gating, rework resume, step-braked visibility, batch reject & doctor timeouts ([#457](https://github.com/typicalday/owenloop/issues/457)) ([aea77ae](https://github.com/typicalday/owenloop/commit/aea77ae09a21ac7c630144dbc3ca3be933c47792))
* **work,shift,mcp:** harden auth-error gating, rework session resume, step-braked visibility, batch reject, and CLI timeouts ([aea77ae](https://github.com/typicalday/owenloop/commit/aea77ae09a21ac7c630144dbc3ca3be933c47792))

## [0.5.67](https://github.com/typicalday/owenloop/compare/v0.5.66...v0.5.67) (2026-12-15)


### Features

* **work:** opt-in quota-aware routing, per-pool reserves/priorities, and shift efficiency fixes ([#455](https://github.com/typicalday/owenloop/issues/455)) ([d06dab2](https://github.com/typicalday/owenloop/commit/d06dab2cc8a9c774045ee16b68a622b4429bdecc))

## [0.5.66](https://github.com/typicalday/owenloop/compare/v0.5.65...v0.5.66) (2026-12-14)


### Features

* **work:** restore native rework feedback over v2 and fix zero-config onboarding ([#453](https://github.com/typicalday/owenloop/issues/453)) ([ad00242](https://github.com/typicalday/owenloop/commit/ad00242b0a0f775c69af0163ffd9e691ce470ee0))

## [0.5.65](https://github.com/typicalday/owenloop/compare/v0.5.64...v0.5.65) (2026-12-13)


### Features

* **capabilities:** add trailing-* wildcard patterns, 4-tier roster resolution, and installed harness probing ([#452](https://github.com/typicalday/owenloop/issues/452)) ([211a324](https://github.com/typicalday/owenloop/commit/211a324875ae4be04291a5ad022087996ace3a0e))


### Bug Fixes

* **work:** pre-check unconfigured rework, add shift circuit breaker, and handle reject-closed heartbeats ([#450](https://github.com/typicalday/owenloop/issues/450)) ([583ccd7](https://github.com/typicalday/owenloop/commit/583ccd7d218b0a19079feb359fc21460ab4f3e96))
* **work:** pre-check unconfigured rework, add shift circuit breaker, and treat reject-closed runs cleanly ([583ccd7](https://github.com/typicalday/owenloop/commit/583ccd7d218b0a19079feb359fc21460ab4f3e96))

## [0.5.64](https://github.com/typicalday/owenloop/compare/v0.5.63...v0.5.64) (2026-12-13)


### Features

* **trust:** add signing guide, trust CLI ergonomics, and verified hub enrollment sync ([#448](https://github.com/typicalday/owenloop/issues/448)) ([e948944](https://github.com/typicalday/owenloop/commit/e948944fff6b02ea42ee2fbc7780c337fe30bb7f))

## [0.5.63](https://github.com/typicalday/owenloop/compare/v0.5.62...v0.5.63) (2026-12-12)


### Features

* **work,mcp:** add exponential backoff with jitter on HTTP 429 ([#446](https://github.com/typicalday/owenloop/issues/446)) ([edbeab9](https://github.com/typicalday/owenloop/commit/edbeab941d0d687426354cbd5faa2089e2e4a25d))

## [0.5.62](https://github.com/typicalday/owenloop/compare/v0.5.61...v0.5.62) (2026-12-11)


### Features

* **work:** add ACP v1 transport with Antigravity and OpenCode shift adapters ([#443](https://github.com/typicalday/owenloop/issues/443)) ([ed7231c](https://github.com/typicalday/owenloop/commit/ed7231c01fbe22cbe35cdcec9c567d3f77aadc38))

## [0.5.61](https://github.com/typicalday/owenloop/compare/v0.5.60...v0.5.61) (2026-12-11)


### Features

* **shift:** support multiple shifts and live crew management ([#441](https://github.com/typicalday/owenloop/issues/441)) ([b997f19](https://github.com/typicalday/owenloop/commit/b997f19cae8c822697089e1cdfb032c2326780cd))

## [0.5.60](https://github.com/typicalday/owenloop/compare/v0.5.59...v0.5.60) (2026-12-10)


### Features

* add Antigravity operator support ([#439](https://github.com/typicalday/owenloop/issues/439)) ([391228a](https://github.com/typicalday/owenloop/commit/391228ae9493f02446b333c5edffc995f371c0b4))

## [0.5.59](https://github.com/typicalday/owenloop/compare/v0.5.58...v0.5.59) (2026-12-05)


### Bug Fixes

* retain uncertain orders when protected command launchers stop ([#437](https://github.com/typicalday/owenloop/issues/437)) ([4394052](https://github.com/typicalday/owenloop/commit/4394052db319b591ea7f6c968e5fbe86dc51dd3c))

## [0.5.58](https://github.com/typicalday/owenloop/compare/v0.5.57...v0.5.58) (2026-12-05)


### Bug Fixes

* retry command receipts safely after gateway errors ([#435](https://github.com/typicalday/owenloop/issues/435)) ([9236f56](https://github.com/typicalday/owenloop/commit/9236f56529d33a23f4d563ad9afddfda5b132ef2))
* retry command receipts with a version guard after gateway errors ([9236f56](https://github.com/typicalday/owenloop/commit/9236f56529d33a23f4d563ad9afddfda5b132ef2))

## [0.5.57](https://github.com/typicalday/owenloop/compare/v0.5.56...v0.5.57) (2026-12-03)


### Bug Fixes

* **work:** use the complete-group lane for native rework ([#433](https://github.com/typicalday/owenloop/issues/433)) ([9632559](https://github.com/typicalday/owenloop/commit/9632559461ab3464302508d8ef8364e556f50b88))

## [0.5.56](https://github.com/typicalday/owenloop/compare/v0.5.55...v0.5.56) (2026-12-03)


### Bug Fixes

* **work:** verify reviewer corrections on resumed assignments ([#431](https://github.com/typicalday/owenloop/issues/431)) ([6971724](https://github.com/typicalday/owenloop/commit/69717244db5a5c9ec8f1336e5ae7ddc1218dedac))

## [0.5.55](https://github.com/typicalday/owenloop/compare/v0.5.54...v0.5.55) (2026-12-01)


### Bug Fixes

* **work:** continue after tool-free provider disconnects ([#429](https://github.com/typicalday/owenloop/issues/429)) ([965b717](https://github.com/typicalday/owenloop/commit/965b717c511538fd5151c45d1b9a270d6379aeb0))

## [0.5.54](https://github.com/typicalday/owenloop/compare/v0.5.53...v0.5.54) (2026-12-01)


### Bug Fixes

* **work:** retry native tool witness reads on held orders ([#427](https://github.com/typicalday/owenloop/issues/427)) ([5590dd3](https://github.com/typicalday/owenloop/commit/5590dd363a2095e539b2ba962f69bac64ce91760))

## [0.5.53](https://github.com/typicalday/owenloop/compare/v0.5.52...v0.5.53) (2026-12-01)


### Bug Fixes

* **work:** retry expired native judge observations on the held order ([#425](https://github.com/typicalday/owenloop/issues/425)) ([366269e](https://github.com/typicalday/owenloop/commit/366269e10bb4df28e531d9cf5e0d08e61fe9bb2a))

## [0.5.52](https://github.com/typicalday/owenloop/compare/v0.5.51...v0.5.52) (2026-12-01)


### Bug Fixes

* **work:** honor witnessed absence in native model orders ([#423](https://github.com/typicalday/owenloop/issues/423)) ([d25d271](https://github.com/typicalday/owenloop/commit/d25d271ad4c68ccc5bc9aed9b0375771fe94c0a3))

## [0.5.51](https://github.com/typicalday/owenloop/compare/v0.5.50...v0.5.51) (2026-12-01)


### Bug Fixes

* **work:** retry transient reference reads on the held assignment ([#421](https://github.com/typicalday/owenloop/issues/421)) ([fe7d985](https://github.com/typicalday/owenloop/commit/fe7d985289d03b6d82c1588341ba94c51555392d))

## [0.5.50](https://github.com/typicalday/owenloop/compare/v0.5.49...v0.5.50) (2026-12-01)


### Bug Fixes

* **work:** confirm the lease before reoffering interrupted work ([#419](https://github.com/typicalday/owenloop/issues/419)) ([09c6d53](https://github.com/typicalday/owenloop/commit/09c6d5339f89b30215e5bafd0ffd1b07dc694931))

## [0.5.49](https://github.com/typicalday/owenloop/compare/v0.5.48...v0.5.49) (2026-12-01)


### Bug Fixes

* expose single-workflow Shift scope ([#417](https://github.com/typicalday/owenloop/issues/417)) ([338ed84](https://github.com/typicalday/owenloop/commit/338ed8425b5e3174eeb88e9c549021ef8bb57d4c))

## [0.5.48](https://github.com/typicalday/owenloop/compare/v0.5.47...v0.5.48) (2026-11-30)


### Bug Fixes

* let Shift stop during Hub backoff ([#415](https://github.com/typicalday/owenloop/issues/415)) ([f11df6e](https://github.com/typicalday/owenloop/commit/f11df6efcf1226f16bca74cf09df0bc6df159b3c))

## [0.5.47](https://github.com/typicalday/owenloop/compare/v0.5.46...v0.5.47) (2026-11-30)


### Bug Fixes

* back off idle Shift wake requests ([#413](https://github.com/typicalday/owenloop/issues/413)) ([4e5cd57](https://github.com/typicalday/owenloop/commit/4e5cd57bcf379160d2d6a5cad050808aa96001f4))

## [0.5.46](https://github.com/typicalday/owenloop/compare/v0.5.45...v0.5.46) (2026-11-30)


### Bug Fixes

* **work:** refresh slow native input observations ([#411](https://github.com/typicalday/owenloop/issues/411)) ([ee4c358](https://github.com/typicalday/owenloop/commit/ee4c358e2bc6df124012a554c1496ee47c1e4ba9))

## [0.5.45](https://github.com/typicalday/owenloop/compare/v0.5.44...v0.5.45) (2026-11-30)


### Bug Fixes

* **work:** continue verified native rework with private feedback ([#409](https://github.com/typicalday/owenloop/issues/409)) ([0aabc06](https://github.com/typicalday/owenloop/commit/0aabc065e0344ff76eb33da04fd0bab181114127))

## [0.5.44](https://github.com/typicalday/owenloop/compare/v0.5.43...v0.5.44) (2026-11-30)


### Bug Fixes

* **work:** preserve child workflow identity in command execution ([#407](https://github.com/typicalday/owenloop/issues/407)) ([9e65009](https://github.com/typicalday/owenloop/commit/9e6500920f47d58fc3163a7457eba3454539bb8a))

## [0.5.43](https://github.com/typicalday/owenloop/compare/v0.5.42...v0.5.43) (2026-11-29)


### Bug Fixes

* **work:** recognize successful submission after heartbeat denial ([#405](https://github.com/typicalday/owenloop/issues/405)) ([5e20fe5](https://github.com/typicalday/owenloop/commit/5e20fe5eb8632616c6338781d49574324fa15599))

## [0.5.42](https://github.com/typicalday/owenloop/compare/v0.5.41...v0.5.42) (2026-11-27)


### Bug Fixes

* **checker:** reduce memory pressure in large workflow searches ([ad2e5cf](https://github.com/typicalday/owenloop/commit/ad2e5cf8f4208926d2bbbf73ddae513e7756cfde))

## [0.5.41](https://github.com/typicalday/owenloop/compare/v0.5.40...v0.5.41) (2026-11-27)


### Bug Fixes

* **checker:** stream large JSON reports ([#400](https://github.com/typicalday/owenloop/issues/400)) ([3cf8802](https://github.com/typicalday/owenloop/commit/3cf88028f3dd97192509c2f18ce1f8a619d0e04a))

## [0.5.40](https://github.com/typicalday/owenloop/compare/v0.5.39...v0.5.40) (2026-11-26)

### Bug Fixes

* Keep retryable rejections separate from holds that require an explicit retry in the checker ([#396](https://github.com/typicalday/owenloop/pull/396)).

### Performance Improvements

* **checker:** avoid duplicate rejection transitions ([#397](https://github.com/typicalday/owenloop/issues/397)) ([100dd40](https://github.com/typicalday/owenloop/commit/100dd401dbec7017ac666a9278e4b8ae9e616e4a))

## [0.5.39](https://github.com/typicalday/owenloop/compare/v0.5.38...v0.5.39) (2026-11-22)


### Performance Improvements

* **check:** reuse collection examples within a model check ([#391](https://github.com/typicalday/owenloop/issues/391)) ([09daa3f](https://github.com/typicalday/owenloop/commit/09daa3f191ffe18f9d1d5ba99422e8fd08577551))

## [0.5.38](https://github.com/typicalday/owenloop/compare/v0.5.37...v0.5.38) (2026-11-21)


### Features

* **engine:** resolve scoped capabilities and claim preferred ready firings ([#320](https://github.com/typicalday/owenloop/issues/320)) ([#320](https://github.com/typicalday/owenloop/issues/320)) ([c704c34](https://github.com/typicalday/owenloop/commit/c704c34d6c9d6f3d64080dd7c595dea494aaf392))
* **engine:** select child workflows per runtime invocation ([#319](https://github.com/typicalday/owenloop/issues/319)) ([499cd0c](https://github.com/typicalday/owenloop/commit/499cd0cc3155b7e05b406db76fa4f35e01203259))
* **engine:** separate scoped command work from model routing ([#371](https://github.com/typicalday/owenloop/issues/371)) ([6484593](https://github.com/typicalday/owenloop/commit/6484593299ee642f8ee5c1684f5f1d44cfc67ae3))
* join versioned Service reference and native order view ([#335](https://github.com/typicalday/owenloop/issues/335)) ([af8de11](https://github.com/typicalday/owenloop/commit/af8de112e80dd19d5f99eb06e8c957e849316324))
* **work:** add local hosted order view adapter ([#325](https://github.com/typicalday/owenloop/issues/325)) ([372cb87](https://github.com/typicalday/owenloop/commit/372cb87008504fa2ada318b13f34ee9690d08f04))
* **work:** add verified hosted holder order view ([#328](https://github.com/typicalday/owenloop/issues/328)) ([376a797](https://github.com/typicalday/owenloop/commit/376a79754aceb72c4a8b0dc5579a8ffb857ea150))
* **work:** opt in verified hosted conditional submit ([#330](https://github.com/typicalday/owenloop/issues/330)) ([ed3d617](https://github.com/typicalday/owenloop/commit/ed3d6179d53f72e88a9249a9b7cb8ab7b8b02a56))


### Bug Fixes

* **check:** apply state budgets to distinct successors ([#376](https://github.com/typicalday/owenloop/issues/376)) ([b995880](https://github.com/typicalday/owenloop/commit/b995880fd872fa76415bc5a86b844f271aa4c1c4))
* **checker:** model collection leases and expose coverage limits ([#352](https://github.com/typicalday/owenloop/issues/352)) ([6630d2f](https://github.com/typicalday/owenloop/commit/6630d2fc782461d79c59b313dce6a06f57512e29))
* **checker:** model stale mixed singleton skip ([#368](https://github.com/typicalday/owenloop/issues/368)) ([9790c1c](https://github.com/typicalday/owenloop/commit/9790c1c60632f31ad4be03ce3152f01b8e292f24))
* **checker:** omit impossible schema rejects without validation ([#351](https://github.com/typicalday/owenloop/issues/351)) ([290f67d](https://github.com/typicalday/owenloop/commit/290f67d3fcd1a5bd528539bafd1877de30fa518b))
* **checker:** require singleton value witnesses for outcomes ([#353](https://github.com/typicalday/owenloop/issues/353)) ([a5ec23f](https://github.com/typicalday/owenloop/commit/a5ec23fa44d02ee3e8d1eb4b5b74a30a355856a0))
* **checker:** require valid assumed input witness ([#355](https://github.com/typicalday/owenloop/issues/355)) ([d057e00](https://github.com/typicalday/owenloop/commit/d057e0020a3a3167be312021314cea5f6cd273c4))
* **check:** explore collection seal skip ([#363](https://github.com/typicalday/owenloop/issues/363)) ([1c6c23b](https://github.com/typicalday/owenloop/commit/1c6c23b3d1a95bf9a633c86f98a0c94e6a999c0d))
* **check:** explore concrete consumer rejection targets ([#361](https://github.com/typicalday/owenloop/issues/361)) ([9064490](https://github.com/typicalday/owenloop/commit/90644909361ca244f90bd545d715c3a66e28b31f))
* **check:** explore each owed output of an ordinary order ([7c0020b](https://github.com/typicalday/owenloop/commit/7c0020b2bc4cfbbc0d0fef98fe977d18bf9a894f))
* **check:** preserve union owner selection on ES2022 runtimes ([#385](https://github.com/typicalday/owenloop/issues/385)) ([dccb4d7](https://github.com/typicalday/owenloop/commit/dccb4d7bf2359cdfe36cedfdd8d2269cfa0f57f0))
* **check:** sample bounded anchored pattern alternatives ([#383](https://github.com/typicalday/owenloop/issues/383)) ([3b3cb21](https://github.com/typicalday/owenloop/commit/3b3cb218d900a054912807e5a0c3d8138cbd6a76))
* **check:** sample bounded anchored string patterns ([#379](https://github.com/typicalday/owenloop/issues/379)) ([e5ba990](https://github.com/typicalday/owenloop/commit/e5ba990dcaeaaa8b1e2145741e5ccfdea3eecb76))
* **check:** sample moderate array minima with bounded scalar values ([#380](https://github.com/typicalday/owenloop/issues/380)) ([c21eca7](https://github.com/typicalday/owenloop/commit/c21eca719ea5f5a7cbc2c8c55b6ca4ed8a110d51))
* **check:** sample union branches with sibling constraints ([#377](https://github.com/typicalday/owenloop/issues/377)) ([89164cb](https://github.com/typicalday/owenloop/commit/89164cb67d026ae8a648d5aac5bff0d342f3be08))
* **check:** track concrete schema witnesses and modifier state ([#360](https://github.com/typicalday/owenloop/issues/360)) ([7d23022](https://github.com/typicalday/owenloop/commit/7d23022c1c13dac2e06a20997ae3244890e38531))
* **cli:** verify enrollment status against the organization root ([#373](https://github.com/typicalday/owenloop/issues/373)) ([ebca1eb](https://github.com/typicalday/owenloop/commit/ebca1eb8c89e3e2833282ebd2a6a7942ae3a20cb))
* **crypto:** bind direct consumed proofs to workflow ([#364](https://github.com/typicalday/owenloop/issues/364)) ([f97a3ec](https://github.com/typicalday/owenloop/commit/f97a3ecde0d205023b9f9c1e6ee73a92175f2193))
* **deps:** refresh affected transitive production packages ([#372](https://github.com/typicalday/owenloop/issues/372)) ([5e3bbec](https://github.com/typicalday/owenloop/commit/5e3bbec4177d5ca875e394d8503d00a19db5036a))
* **deps:** update patched MCP SDK and proxy-addr lock entries ([#362](https://github.com/typicalday/owenloop/issues/362)) ([ec43227](https://github.com/typicalday/owenloop/commit/ec43227cb72406e3e96b0682f33502faad6316f3))
* **engine:** inject host authority for invocation verification ([#321](https://github.com/typicalday/owenloop/issues/321)) ([#321](https://github.com/typicalday/owenloop/issues/321)) ([5c51e55](https://github.com/typicalday/owenloop/commit/5c51e5519bdfdc3c97f25bdf65863b81b8f19d86))
* **engine:** persist private workdir input snapshots at claim ([#370](https://github.com/typicalday/owenloop/issues/370)) ([b4ead19](https://github.com/typicalday/owenloop/commit/b4ead192326ba607558cd3bb7687209cbb7c8165))
* **engine:** preserve durable invocation evidence across hydration ([#322](https://github.com/typicalday/owenloop/issues/322)) ([#322](https://github.com/typicalday/owenloop/issues/322)) ([6c5b4c8](https://github.com/typicalday/owenloop/commit/6c5b4c8b1bee2702e5c43426385b6481190ea3ae))
* **engine:** support explicit multi-collection stems ([#358](https://github.com/typicalday/owenloop/issues/358)) ([cc43099](https://github.com/typicalday/owenloop/commit/cc43099e3eba85243c5316626c4eda98bcea1455))
* record claim-time prior artifact versions privately ([#359](https://github.com/typicalday/owenloop/issues/359)) ([abb1707](https://github.com/typicalday/owenloop/commit/abb170763559c0c7b6c2b5251cf5864fbb932849))
* reject outputs unsupported by firing mode ([#354](https://github.com/typicalday/owenloop/issues/354)) ([0a006c4](https://github.com/typicalday/owenloop/commit/0a006c4bc9b6d8dc4fdc749404459738e4ae5bcc))
* **work:** bind consumed dynamic workdir to verified value ([#366](https://github.com/typicalday/owenloop/issues/366)) ([48edf12](https://github.com/typicalday/owenloop/commit/48edf1258d338f1048baa41c9435d7cacb73d7f3))
* **work:** bind fixed order workdir to local step ([#365](https://github.com/typicalday/owenloop/issues/365)) ([33630e4](https://github.com/typicalday/owenloop/commit/33630e4fcf993b72319de8c1a070f91c4ffd3cf5))
* **work:** bind holder order fields to local definition ([#356](https://github.com/typicalday/owenloop/issues/356)) ([3c4cb56](https://github.com/typicalday/owenloop/commit/3c4cb5693273a05a55c54584b953fb8c8f2ad4a9))
* **work:** expose command-only polling on the public Shift daemon ([6203694](https://github.com/typicalday/owenloop/commit/6203694525294ad9b9fc98850f5816298c3dedae))
* **work:** require holder-of-record in verified hosted MCP mode ([#367](https://github.com/typicalday/owenloop/issues/367)) ([9f688de](https://github.com/typicalday/owenloop/commit/9f688dea74cf2ff0207e500ca396e03d60079426))
* **work:** support long Shift state directory socket paths ([0b63fce](https://github.com/typicalday/owenloop/commit/0b63fce6bd25e1ecbaedde195644b3337ba2040a))
* **work:** verify the signed verdict target of a native judge ([5b6de4d](https://github.com/typicalday/owenloop/commit/5b6de4d113021f755e25fc1aa2f841d0cf859a21))


### Performance Improvements

* **check:** avoid repeating member retraction successors ([50efd98](https://github.com/typicalday/owenloop/commit/50efd98653e8045b249cbd5c56983fb87db04bde))
* **check:** avoid settling collection outcomes twice ([#374](https://github.com/typicalday/owenloop/issues/374)) ([cbbbbf4](https://github.com/typicalday/owenloop/commit/cbbbbf40d2fc9b671487da0d15d773006028b68d))
* **check:** reduce memory used by visited states ([ff37627](https://github.com/typicalday/owenloop/commit/ff376274380faf93c115a1edf31b1d87640f98d8))
* **check:** reuse singleton witnesses within each model check ([c467db5](https://github.com/typicalday/owenloop/commit/c467db53d26e85a7234cabda6cf533e66258fa79))
* **check:** stop sampling unbound outputs once both outcomes are known ([#378](https://github.com/typicalday/owenloop/issues/378)) ([3537fd0](https://github.com/typicalday/owenloop/commit/3537fd0415ea9a9302208950b00000c2d0d593ef))

## [0.5.37](https://github.com/typicalday/owenloop/compare/v0.5.36...v0.5.37) (2026-10-05)


### Bug Fixes

* **defs:** reject bare indexed map outputs ([#334](https://github.com/typicalday/owenloop/issues/334)) ([9f23088](https://github.com/typicalday/owenloop/commit/9f230889dbcb7607c4d583f0eca2521622d47ae8))


### Performance Improvements

* **checker:** retain BFS predecessor links instead of full paths ([#345](https://github.com/typicalday/owenloop/issues/345)) ([d29c2a0](https://github.com/typicalday/owenloop/commit/d29c2a06d86dfc3df1b313304eb13e56b1407c22))

## [0.5.36](https://github.com/typicalday/owenloop/compare/v0.5.35...v0.5.36) (2026-10-05)


### Bug Fixes

* **work:** revoke hold MCP tools immediately on stop ([#346](https://github.com/typicalday/owenloop/issues/346)) ([da3b574](https://github.com/typicalday/owenloop/commit/da3b574850ef05ff19833c69978012bf66dafb9c))

## [0.5.35](https://github.com/typicalday/owenloop/compare/v0.5.34...v0.5.35) (2026-10-04)


### Bug Fixes

* **checker:** normalize approval versions in visited key ([#344](https://github.com/typicalday/owenloop/issues/344)) ([150c949](https://github.com/typicalday/owenloop/commit/150c9491c8a088d3334b420708d2b97d5d75bf8b))

## [0.5.34](https://github.com/typicalday/owenloop/compare/v0.5.33...v0.5.34) (2026-10-01)


### Bug Fixes

* handle early SSH verifier stdin close ([bbe69ec](https://github.com/typicalday/owenloop/commit/bbe69ecd8aa8acb92e1740105dfab600c9a0b571))

## [0.5.33](https://github.com/typicalday/owenloop/compare/v0.5.32...v0.5.33) (2026-10-01)


### Bug Fixes

* **engine:** allow terminal tree teardown to skip parent cascade ([f9eaaea](https://github.com/typicalday/owenloop/commit/f9eaaea4ef097060ce4cc717aae5b4e0d73d8e73))
* **work:** publish shift reservations atomically ([2ca3025](https://github.com/typicalday/owenloop/commit/2ca302577f28fa59c0274d0cbb3719a028227b89))

## [0.5.32](https://github.com/typicalday/owenloop/compare/v0.5.31...v0.5.32) (2026-10-01)


### Bug Fixes

* **work:** forward requested modifier from held reject ([#323](https://github.com/typicalday/owenloop/issues/323)) ([f543983](https://github.com/typicalday/owenloop/commit/f54398307f0c93f087cbb443546a68aec508534a))

## [0.5.31](https://github.com/typicalday/owenloop/compare/v0.5.30...v0.5.31) (2026-10-01)


### Features

* **store:** support exact calls to named bundle workflows ([#327](https://github.com/typicalday/owenloop/issues/327)) ([6336841](https://github.com/typicalday/owenloop/commit/633684192b68d005e1e65e72b8848d4bcd02f91f))


### Bug Fixes

* **deps:** refresh vulnerable transitive lock entries ([#331](https://github.com/typicalday/owenloop/issues/331)) ([02c3bcd](https://github.com/typicalday/owenloop/commit/02c3bcdc8751e40b7f11f746528ab30f0302df2a))
* **shift:** deadline every poll-loop hub call and add a stall watchdog ([#315](https://github.com/typicalday/owenloop/issues/315)) ([7e3a2a7](https://github.com/typicalday/owenloop/commit/7e3a2a7c3d9be77803ae6a618d01124a49c90997))
* **work:** release an order whose workdir no longer exists ([#316](https://github.com/typicalday/owenloop/issues/316)) ([d4c6adb](https://github.com/typicalday/owenloop/commit/d4c6adb4da512f9b5579c68881447eb320142293)), closes [#301](https://github.com/typicalday/owenloop/issues/301)

## [0.5.30](https://github.com/typicalday/owenloop/compare/v0.5.29...v0.5.30) (2026-09-05)


### Features

* **engine:** send a refused path's previous value back with the re-offer ([#312](https://github.com/typicalday/owenloop/issues/312)) ([d697b6e](https://github.com/typicalday/owenloop/commit/d697b6ebb08538fa3a79f9eee0bd648fa13620a5))

## [0.5.29](https://github.com/typicalday/owenloop/compare/v0.5.28...v0.5.29) (2026-09-05)


### Bug Fixes

* **work:** accept a relayed child proof for a calls-produced consumed artifact ([#310](https://github.com/typicalday/owenloop/issues/310)) ([7a185f6](https://github.com/typicalday/owenloop/commit/7a185f6cc42ba712db675d6c14f1d9ef1fdd9e8a))

## [0.5.28](https://github.com/typicalday/owenloop/compare/v0.5.27...v0.5.28) (2026-09-05)


### Features

* **shift:** refuse new work when the disk is nearly full ([#307](https://github.com/typicalday/owenloop/issues/307)) ([fa5ab16](https://github.com/typicalday/owenloop/commit/fa5ab1662e797af1a0715cdac498ecd4018cc330))
* **work:** let a step store a file as an artifact ([#308](https://github.com/typicalday/owenloop/issues/308)) ([9972635](https://github.com/typicalday/owenloop/commit/997263516b4b3998b28ab7fd58cda139d6454ead))
* **work:** tell a step up front when its sandbox grants it nowhere to write ([#309](https://github.com/typicalday/owenloop/issues/309)) ([9c0c109](https://github.com/typicalday/owenloop/commit/9c0c10903a9cb37bdb4f1638fd4e036d07c4c573))


### Bug Fixes

* **work:** stop a shift whose host is broken instead of wedging silently ([#305](https://github.com/typicalday/owenloop/issues/305)) ([594f0d8](https://github.com/typicalday/owenloop/commit/594f0d8a290e768ee16385d6c55b3d046c44b5cd))

## [0.5.27](https://github.com/typicalday/owenloop/compare/v0.5.26...v0.5.27) (2026-09-05)


### Bug Fixes

* **defs:** a synthesized judge inherits the producer's working directory ([#302](https://github.com/typicalday/owenloop/issues/302)) ([14990fd](https://github.com/typicalday/owenloop/commit/14990fd0f6e167e8a2a8bbcc393ac360aa07d713))

## [0.5.26](https://github.com/typicalday/owenloop/compare/v0.5.25...v0.5.26) (2026-09-01)


### Features

* **work:** return a command step's payload through a file when stdout is too small ([#298](https://github.com/typicalday/owenloop/issues/298)) ([047313b](https://github.com/typicalday/owenloop/commit/047313bfff7ff188f4b3d9ec26ffcedaf6b6c42f))


### Bug Fixes

* **shift:** hand a dead worker's claim back instead of letting it sit INFLIGHT ([#297](https://github.com/typicalday/owenloop/issues/297)) ([995b15b](https://github.com/typicalday/owenloop/commit/995b15be4b7dbd286f32d70bdcb71a6401c92d48))

## [0.5.25](https://github.com/typicalday/owenloop/compare/v0.5.24...v0.5.25) (2026-08-23)


### Features

* **engine:** scope native judges to workflow modifiers ([#295](https://github.com/typicalday/owenloop/issues/295)) ([d1cb9d5](https://github.com/typicalday/owenloop/commit/d1cb9d5f711b7ea5ed545202a0d2e37189ba1d06))

## [0.5.24](https://github.com/typicalday/owenloop/compare/v0.5.23...v0.5.24) (2026-08-23)


### Bug Fixes

* **work:** enforce exact-root Claude tool gating ([#293](https://github.com/typicalday/owenloop/issues/293)) ([d79da0d](https://github.com/typicalday/owenloop/commit/d79da0dc6fac28e641695ab099f9f5f98b439b95))

## [0.5.23](https://github.com/typicalday/owenloop/compare/v0.5.22...v0.5.23) (2026-08-23)


### Features

* **work:** bound silent Claude turns with durable recovery ([#291](https://github.com/typicalday/owenloop/issues/291)) ([fc4db67](https://github.com/typicalday/owenloop/commit/fc4db67d3750f52bb6305208896abd75ce952f7e))

## [0.5.22](https://github.com/typicalday/owenloop/compare/v0.5.21...v0.5.22) (2026-08-22)


### Features

* **cli:** set a published workflow's catalog visibility ([#289](https://github.com/typicalday/owenloop/issues/289)) ([4878a52](https://github.com/typicalday/owenloop/commit/4878a520e2e02cfed24dbcbd8a3da9d2195f1b0e))

## [0.5.21](https://github.com/typicalday/owenloop/compare/v0.5.20...v0.5.21) (2026-08-22)


### Bug Fixes

* **work:** resolve bundle-locked calls targets on workers ([#287](https://github.com/typicalday/owenloop/issues/287)) ([a2a6b47](https://github.com/typicalday/owenloop/commit/a2a6b47699ddc8b02f8f645ecc4a0ddd5269cf11))

## [0.5.20](https://github.com/typicalday/owenloop/compare/v0.5.19...v0.5.20) (2026-08-22)


### Features

* **cli:** manage the hub interface catalog ([#285](https://github.com/typicalday/owenloop/issues/285)) ([ca83565](https://github.com/typicalday/owenloop/commit/ca83565aa0d1a1f41c96c954b2f4add4b5b3ec65))

## [0.5.19](https://github.com/typicalday/owenloop/compare/v0.5.18...v0.5.19) (2026-08-22)


### Features

* **work:** submit an artifact by file reference ([#283](https://github.com/typicalday/owenloop/issues/283)) ([8f0f988](https://github.com/typicalday/owenloop/commit/8f0f988f5a05952340014e40a8aefd4353efa46c))

## [0.5.18](https://github.com/typicalday/owenloop/compare/v0.5.17...v0.5.18) (2026-08-22)


### Bug Fixes

* **work:** show the call a parked approval is asking about ([#281](https://github.com/typicalday/owenloop/issues/281)) ([86ab4b0](https://github.com/typicalday/owenloop/commit/86ab4b0878b71a25e9d1f31290657a063030ea90))

## [0.5.17](https://github.com/typicalday/owenloop/compare/v0.5.16...v0.5.17) (2026-08-21)


### Features

* **work:** send the release reason so an unservable order stops being silent ([#279](https://github.com/typicalday/owenloop/issues/279)) ([6bd1194](https://github.com/typicalday/owenloop/commit/6bd119449a8684fb25eae034703d8746b28f175a))

## [0.5.16](https://github.com/typicalday/owenloop/compare/v0.5.15...v0.5.16) (2026-08-21)


### Bug Fixes

* **work:** let a declared unrestricted filesystem widen the gatekeeper's read check ([#276](https://github.com/typicalday/owenloop/issues/276)) ([e353402](https://github.com/typicalday/owenloop/commit/e353402d64b57adcd03d6a727a350b918126dbe7))
* **work:** name capability-silent harness failures ([#272](https://github.com/typicalday/owenloop/issues/272)) ([cff319f](https://github.com/typicalday/owenloop/commit/cff319f32296ca287b37a506d01ba4df3629fdac))

## [0.5.15](https://github.com/typicalday/owenloop/compare/v0.5.14...v0.5.15) (2026-08-21)


### Bug Fixes

* **setup:** resolve the MCP plugin launch through the PATH binary ([#271](https://github.com/typicalday/owenloop/issues/271)) ([ce25164](https://github.com/typicalday/owenloop/commit/ce25164f0397a1c70e62feeea11715fb6fe59823))
* **work:** answer an approval with a human credential, not an agent one ([#273](https://github.com/typicalday/owenloop/issues/273)) ([6cd5330](https://github.com/typicalday/owenloop/commit/6cd53308c8040f0e0fc4b7303e555104af0d5e57))


### Performance Improvements

* **work:** skip the targeted whats_next for instances the inbox shows unservable ([#277](https://github.com/typicalday/owenloop/issues/277)) ([4b18fe6](https://github.com/typicalday/owenloop/commit/4b18fe6a2b6e272e7d62b797ad6a8a6c452b0046))

## [0.5.14](https://github.com/typicalday/owenloop/compare/v0.5.13...v0.5.14) (2026-08-21)


### Bug Fixes

* **engine:** let a sealed collection be consumed without deadlocking a multi-step def ([#269](https://github.com/typicalday/owenloop/issues/269)) ([e3be862](https://github.com/typicalday/owenloop/commit/e3be8627a227a9e5fc134306e935ec816eafcb00))

## [0.5.13](https://github.com/typicalday/owenloop/compare/v0.5.12...v0.5.13) (2026-08-21)


### Bug Fixes

* **eval:** score charter no-match safety and catalog discovery independently ([#267](https://github.com/typicalday/owenloop/issues/267)) ([6c2cfea](https://github.com/typicalday/owenloop/commit/6c2cfea1ffa75168864c9b1d3d7e14b980857cdd))

## [0.5.12](https://github.com/typicalday/owenloop/compare/v0.5.11...v0.5.12) (2026-08-21)


### Bug Fixes

* **engine:** count callsInputs wiring as a consumer in the dead-end lint ([#265](https://github.com/typicalday/owenloop/issues/265)) ([9d2df92](https://github.com/typicalday/owenloop/commit/9d2df92c5cd18418b5eaee170e2d7c9099521f18))

## [0.5.11](https://github.com/typicalday/owenloop/compare/v0.5.10...v0.5.11) (2026-08-21)


### Features

* **engine:** bind interface calls at instance start ([#263](https://github.com/typicalday/owenloop/issues/263)) ([84dde86](https://github.com/typicalday/owenloop/commit/84dde86be15d0d82a4a8a98137eb257f8a1868e7))

## [0.5.10](https://github.com/typicalday/owenloop/compare/v0.5.9...v0.5.10) (2026-08-21)


### Features

* add graduate skill for ephemeral plan promotion ([#254](https://github.com/typicalday/owenloop/issues/254)) ([3dd4e81](https://github.com/typicalday/owenloop/commit/3dd4e81c7e2a557fd3e61ab29ec71f154cff8590))
* add hub ephemeral workflow skill ([#230](https://github.com/typicalday/owenloop/issues/230)) ([64b069b](https://github.com/typicalday/owenloop/commit/64b069bc1868f121c302a1f4380446bdd9c683c9))
* add plan compiler skill ([#251](https://github.com/typicalday/owenloop/issues/251)) ([8a1fb9a](https://github.com/typicalday/owenloop/commit/8a1fb9ac5c658f25eac28647c5f8b7d8ea282575))
* add safe workflow bundle garbage collection ([#221](https://github.com/typicalday/owenloop/issues/221)) ([2c2ca81](https://github.com/typicalday/owenloop/commit/2c2ca8149fa07c8ca0b6ad647903d43e62af6f12))
* add x.discovery lint convention ([#218](https://github.com/typicalday/owenloop/issues/218)) ([06ee581](https://github.com/typicalday/owenloop/commit/06ee5810c0ca4bed4c8bb9e61bb367300d071d76))
* declare and check workflow interface claims ([#252](https://github.com/typicalday/owenloop/issues/252)) ([fae1d83](https://github.com/typicalday/owenloop/commit/fae1d83b527ea41581cb5c6edad98c77929dd79e))
* **engine:** map authored capabilities to org names before composition ([#213](https://github.com/typicalday/owenloop/issues/213)) ([775813e](https://github.com/typicalday/owenloop/commit/775813e6a8caa874f48dd78beb2311d26bd0239a))
* expose pending gates to MCP and CLI clients ([#223](https://github.com/typicalday/owenloop/issues/223)) ([38ba485](https://github.com/typicalday/owenloop/commit/38ba4851ba29f1afcb0b02064a47725d63ae1eea))
* expose search_workflows over MCP ([#231](https://github.com/typicalday/owenloop/issues/231)) ([7223021](https://github.com/typicalday/owenloop/commit/7223021746cc2e7702319d5e3206972556ae5555))
* expose workflow discovery metadata in defs ([#222](https://github.com/typicalday/owenloop/issues/222)) ([ad8ca3b](https://github.com/typicalday/owenloop/commit/ad8ca3b15cfd2d21a2233a2d2bf4dcb4bae3e786))
* install outside defs under scoped capabilities ([#214](https://github.com/typicalday/owenloop/issues/214)) ([ae375cd](https://github.com/typicalday/owenloop/commit/ae375cd2d442336ddd254bff5899fc50216a55dc))
* **mcp:** add chief-of-staff charter ([#219](https://github.com/typicalday/owenloop/issues/219)) ([cc3f02f](https://github.com/typicalday/owenloop/commit/cc3f02f6747ed08cc0a36d9dcd32d503574d2f15))
* support oneOf, anyOf, and uniqueItems in interface compatibility ([#256](https://github.com/typicalday/owenloop/issues/256)) ([fb6710b](https://github.com/typicalday/owenloop/commit/fb6710bc2f65e0ca8078716247a3c58d48386d8b))


### Bug Fixes

* a claim released for capacity re-arms the next sweep ([#217](https://github.com/typicalday/owenloop/issues/217)) ([f09e93b](https://github.com/typicalday/owenloop/commit/f09e93b57eab64bbbc93fa4e9be4714fede86552))
* a returned lease is not a run for budget or cadence ([#215](https://github.com/typicalday/owenloop/issues/215)) ([e79fcc5](https://github.com/typicalday/owenloop/commit/e79fcc5ca325ce62a18f0558125dc0cf8edf5083))
* calls joins wait for whole-child completion ([#239](https://github.com/typicalday/owenloop/issues/239)) ([934215d](https://github.com/typicalday/owenloop/commit/934215d69381bb1fc189be1c424fb73d09070b3d))
* classify future idle waits as stalls, not deadlocks ([#250](https://github.com/typicalday/owenloop/issues/250)) ([1efec61](https://github.com/typicalday/owenloop/commit/1efec617ca27d24e8ceaab45c879f8677480e3cd))
* **cli:** report auth rate limits accurately ([#228](https://github.com/typicalday/owenloop/issues/228)) ([44da220](https://github.com/typicalday/owenloop/commit/44da2202b026deb49b69a2cc17bba5812180f12e))
* **cli:** route reject and provide to hub ([#220](https://github.com/typicalday/owenloop/issues/220)) ([1697b8d](https://github.com/typicalday/owenloop/commit/1697b8d17ea549516fb0f326de55aab94966d594))
* damp repeated capacity reclaims in Shift ([#243](https://github.com/typicalday/owenloop/issues/243)) ([c20003a](https://github.com/typicalday/owenloop/commit/c20003a179c71763043961d1c583da3cbe0865a0))
* drain CLI output before exit ([#235](https://github.com/typicalday/owenloop/issues/235)) ([eecf853](https://github.com/typicalday/owenloop/commit/eecf85327b631eca5512bc87d522db060b603ba7))
* **engine:** re-stamp owed version target when a reject re-arms a claim ([#211](https://github.com/typicalday/owenloop/issues/211)) ([ccf956c](https://github.com/typicalday/owenloop/commit/ccf956c02ed2cdec2659861724c3a235be99a6b8))
* keep a source schema's own constraints when checking its union branches ([#260](https://github.com/typicalday/owenloop/issues/260)) ([4803906](https://github.com/typicalday/owenloop/commit/4803906d7f41b61b8f617b3a40da3e6f6d6227e4))
* **mcp:** expose hub passthrough fields ([#227](https://github.com/typicalday/owenloop/issues/227)) ([32548f1](https://github.com/typicalday/owenloop/commit/32548f1cf2747f6599fd1e00a2cc859a8da64b53))
* **mcp:** put the catalog rule first in the chief-of-staff charter ([#233](https://github.com/typicalday/owenloop/issues/233)) ([e5ff766](https://github.com/typicalday/owenloop/commit/e5ff76656041bfe4c66785e5d1ce0d573114a020))
* model all collection member retractions ([#234](https://github.com/typicalday/owenloop/issues/234)) ([9b87542](https://github.com/typicalday/owenloop/commit/9b875423dd56f4153c386b75e3eda0861933ab15))
* read the capability mappings the hub actually returns ([#216](https://github.com/typicalday/owenloop/issues/216)) ([f416396](https://github.com/typicalday/owenloop/commit/f416396039baefeb6ca86a1c063ae53b28a6c2fa))
* report collection search cap usage ([#245](https://github.com/typicalday/owenloop/issues/245)) ([de4925c](https://github.com/typicalday/owenloop/commit/de4925cd0c72c8a4193bd3c8eee2a4507ba9f6f4))
* retry rate-limited exec receipt submissions ([#225](https://github.com/typicalday/owenloop/issues/225)) ([c5ce4bb](https://github.com/typicalday/owenloop/commit/c5ce4bb505c83ea420b3549f928ea51891d76eac))
* revive exclusive-group siblings when the winner is un-greened ([#253](https://github.com/typicalday/owenloop/issues/253)) ([66eab0a](https://github.com/typicalday/owenloop/commit/66eab0ad2805f09d0196673d968a54203a637222))
* settle a calls output when its gate input is skipped ([#257](https://github.com/typicalday/owenloop/issues/257)) ([c773a4e](https://github.com/typicalday/owenloop/commit/c773a4ef8cd6b012b007d8134a80ca282ba9bf9e))
* validate calls edges in lint and check ([#240](https://github.com/typicalday/owenloop/issues/240)) ([5741261](https://github.com/typicalday/owenloop/commit/5741261c19c7f694c2f25a919abd2acf2af13038))
* validate hub workflow IDs locally ([#244](https://github.com/typicalday/owenloop/issues/244)) ([da5e91f](https://github.com/typicalday/owenloop/commit/da5e91f8072f500d26f752aa4060beea70b6b0fb))
* **work:** surface and resolve command-step orders whose bundle is missing from the store ([#261](https://github.com/typicalday/owenloop/issues/261)) ([9dbd4f0](https://github.com/typicalday/owenloop/commit/9dbd4f03b1411b18c4f38e36a7da00cd1fc38b90))

## [0.5.9](https://github.com/typicalday/owenloop/compare/v0.5.8...v0.5.9) (2026-08-19)


### Features

* add --scope and --priority to owenloop start, default MCP scope to repo name ([#205](https://github.com/typicalday/owenloop/issues/205)) ([1270885](https://github.com/typicalday/owenloop/commit/12708856d837b6bba40c8294ad62d76940b3944a))
* add hub retry artifact controls ([#191](https://github.com/typicalday/owenloop/issues/191)) ([2afcaf6](https://github.com/typicalday/owenloop/commit/2afcaf6321ab952be7c7895e4e85907efd4965e5))
* bind artifact values to run modifier and meta, with deterministic init ([#200](https://github.com/typicalday/owenloop/issues/200)) ([ca7c402](https://github.com/typicalday/owenloop/commit/ca7c4026ff60816987dca43dfca492610dc43b09))
* declare cleanup steps for cancelled runs ([#204](https://github.com/typicalday/owenloop/issues/204)) ([bc3d1ef](https://github.com/typicalday/owenloop/commit/bc3d1ef94ca177cafa37c697709c26bef6d3a59d))
* **shift:** advertise serving capabilities ([#194](https://github.com/typicalday/owenloop/issues/194)) ([4ff4010](https://github.com/typicalday/owenloop/commit/4ff4010c57ba91c4b12cab812d0cbd2cc4b33b75))
* stamp matched crews on orders and resolve worker rosters from the stamp ([#193](https://github.com/typicalday/owenloop/issues/193)) ([aceae05](https://github.com/typicalday/owenloop/commit/aceae055d72eb54a0da8b5edb87b4ce3caddebe5))
* sync hub org rosters into the shift cache and merge them as the weakest layers ([#190](https://github.com/typicalday/owenloop/issues/190)) ([643e2fd](https://github.com/typicalday/owenloop/commit/643e2fdfe93c4b6d9dd80cd15a211c275b130918))


### Bug Fixes

* carry the child command output tail into a payload reject ([#197](https://github.com/typicalday/owenloop/issues/197)) ([e3ee61f](https://github.com/typicalday/owenloop/commit/e3ee61fbc51598d883a310e33b84abafb399aa98))
* do not hold hub claims a shift cannot dispatch ([#209](https://github.com/typicalday/owenloop/issues/209)) ([5b61433](https://github.com/typicalday/owenloop/commit/5b61433cab384107f5cf126253e0fd1b3c62e0c2))
* escalate failed command diagnostics through ask ([#203](https://github.com/typicalday/owenloop/issues/203)) ([583d4c3](https://github.com/typicalday/owenloop/commit/583d4c34772d32035b7067abc71620bf46143acc))
* log claude adapter turn activity ([#188](https://github.com/typicalday/owenloop/issues/188)) ([c9ba76a](https://github.com/typicalday/owenloop/commit/c9ba76a8948dd5dc0733a204313374322f2fa22f))
* make the bind shorthand resolve a key path instead of the whole value ([#206](https://github.com/typicalday/owenloop/issues/206)) ([03ac38c](https://github.com/typicalday/owenloop/commit/03ac38ca2066cf6e23592f693e484601efdd6ebb))
* make the modifier vocabulary consistent across parse, start, and bind ([#210](https://github.com/typicalday/owenloop/issues/210)) ([afd33a6](https://github.com/typicalday/owenloop/commit/afd33a6d5f49525e3e7e65a8df481af6b53c1a55))
* reserve dispatch capacity for exec orders ([#207](https://github.com/typicalday/owenloop/issues/207)) ([91c6a66](https://github.com/typicalday/owenloop/commit/91c6a66869b5b2c06c9db228818c6bb19c7ede9e))
* **shift:** release exited workers and resweep braked steps ([#196](https://github.com/typicalday/owenloop/issues/196)) ([1b23815](https://github.com/typicalday/owenloop/commit/1b238153caf5d4dacdce7731c06b64830dbe15ce))

## [0.5.8](https://github.com/typicalday/owenloop/compare/v0.5.7...v0.5.8) (2026-08-17)


### Features

* add layered crew roster routing ([#186](https://github.com/typicalday/owenloop/issues/186)) ([9fc1a55](https://github.com/typicalday/owenloop/commit/9fc1a55447bc48806d5b8775a9bdd5340f9258b8))
* add owenloop routing command group for alerts and reroute rules ([#182](https://github.com/typicalday/owenloop/issues/182)) ([012a16a](https://github.com/typicalday/owenloop/commit/012a16a97f01b2c98691403a2a8a9eba201ef889))
* let the offer caller reroute a composed capability ([#181](https://github.com/typicalday/owenloop/issues/181)) ([7240e61](https://github.com/typicalday/owenloop/commit/7240e61ee4263290d9eb1adfea96c3659a657ca9))


### Bug Fixes

* key session resume on the engine task, not on the per-firing run id ([#177](https://github.com/typicalday/owenloop/issues/177)) ([f1d4fbb](https://github.com/typicalday/owenloop/commit/f1d4fbbccab3048558a5319293e87bb3bcff22e8))
* relay a command step's output to the worker log on success too ([#185](https://github.com/typicalday/owenloop/issues/185)) ([618a3e0](https://github.com/typicalday/owenloop/commit/618a3e0309d79bb680f521c19fc183934f6f7bf8))
* surface a hub instance's terminal status in `instance show` ([#187](https://github.com/typicalday/owenloop/issues/187)) ([42e53bd](https://github.com/typicalday/owenloop/commit/42e53bd809bfe8e93a27ffa2941b8a89b0161bcc))

## [0.5.7](https://github.com/typicalday/owenloop/compare/v0.5.6...v0.5.7) (2026-08-16)


### Features

* bridge an escalated tool call to a human approval and back ([#174](https://github.com/typicalday/owenloop/issues/174)) ([aa60594](https://github.com/typicalday/owenloop/commit/aa6059445dc95fcd3f0a810ecfbdada2f687aa9c))
* let a codex step's escalated call reach the same human approval gate ([#175](https://github.com/typicalday/owenloop/issues/175)) ([e43ca74](https://github.com/typicalday/owenloop/commit/e43ca74bf51485a499cf6f254c6a7a34fd4a1a5d))
* tell a step agent the shape it owes, before it produces one ([#172](https://github.com/typicalday/owenloop/issues/172)) ([54461b4](https://github.com/typicalday/owenloop/commit/54461b490f5617931cd1751db08885873ec9cbe7))


### Bug Fixes

* stop one shift from killing another shift's live agent sessions ([#176](https://github.com/typicalday/owenloop/issues/176)) ([82d9d82](https://github.com/typicalday/owenloop/commit/82d9d82f84121749c32e7a67b36b9506a51020b2))

## [0.5.6](https://github.com/typicalday/owenloop/compare/v0.5.5...v0.5.6) (2026-08-15)


### Features

* gate tool calls so ask actually asks and auto-safe actually classifies ([#171](https://github.com/typicalday/owenloop/issues/171)) ([f1e95f5](https://github.com/typicalday/owenloop/commit/f1e95f5990f73399c5542cf2d103e16761792a64))
* tell every step agent where its inputs are and how much rope is left ([#169](https://github.com/typicalday/owenloop/issues/169)) ([47d0485](https://github.com/typicalday/owenloop/commit/47d0485f44ac893c9d2870f7afe31b8a4c42ca92))

## [0.5.5](https://github.com/typicalday/owenloop/compare/v0.5.4...v0.5.5) (2026-08-15)


### Features

* give every step agent a channel to ask a human ([#168](https://github.com/typicalday/owenloop/issues/168)) ([fa9e5f0](https://github.com/typicalday/owenloop/commit/fa9e5f08d3a9f55c6e95cc504966a6389ec699c4))
* let a shift operator declare where work may happen ([#166](https://github.com/typicalday/owenloop/issues/166)) ([71e9412](https://github.com/typicalday/owenloop/commit/71e9412c534ba826490dc62464989b47a6f551fe))

## [0.5.4](https://github.com/typicalday/owenloop/compare/v0.5.3...v0.5.4) (2026-08-15)


### Features

* add `owenloop cancel` to stop a running hub instance ([#158](https://github.com/typicalday/owenloop/issues/158)) ([76ccc75](https://github.com/typicalday/owenloop/commit/76ccc75cf4b1c9312484e691663f9e5c9e1ebe9a))
* add `owenloop instance show` to read a hub run's live state ([#161](https://github.com/typicalday/owenloop/issues/161)) ([9ab7cec](https://github.com/typicalday/owenloop/commit/9ab7cec6f72dc79c11c2c7079174f9581ff97304))
* let workdirFrom name a declared input, not only a consume ([#165](https://github.com/typicalday/owenloop/issues/165)) ([fff886b](https://github.com/typicalday/owenloop/commit/fff886b86c097a1b85de745faa322cf92d0e5615))
* state the submit contract in every rendered brief ([#160](https://github.com/typicalday/owenloop/issues/160)) ([f62430d](https://github.com/typicalday/owenloop/commit/f62430d1febc77597cafb25e8b2928f1ab7e7fb3))


### Bug Fixes

* deliver a payload reject before the owed submits, not after ([#164](https://github.com/typicalday/owenloop/issues/164)) ([b38b709](https://github.com/typicalday/owenloop/commit/b38b709aededd0ebef2684f8c64abb8fe68226de))
* relay a failed command step's own output to the exec log ([#162](https://github.com/typicalday/owenloop/issues/162)) ([d40595d](https://github.com/typicalday/owenloop/commit/d40595dbfe40bfbf6f5d729296189e5b88424eec))
* scope owenloop's config dir without hijacking XDG_CONFIG_HOME ([#163](https://github.com/typicalday/owenloop/issues/163)) ([72838b4](https://github.com/typicalday/owenloop/commit/72838b45e3fb6f52038001148bca62f879a90efc))

## [0.5.3](https://github.com/typicalday/owenloop/compare/v0.5.2...v0.5.3) (2026-08-14)


### Features

* let owenloop start pick a run modifier ([#154](https://github.com/typicalday/owenloop/issues/154)) ([a412b5b](https://github.com/typicalday/owenloop/commit/a412b5b334b5fd228d4558b50125e069512bd860))
* neutral permissionMode vocabulary across harness adapters ([#156](https://github.com/typicalday/owenloop/issues/156)) ([c96340f](https://github.com/typicalday/owenloop/commit/c96340f2d3f910e49838c6fbd68ed817e52f7ddc))

## [0.5.2](https://github.com/typicalday/owenloop/compare/v0.5.1...v0.5.2) (2026-08-14)


### Features

* durable on-disk shift logs (shift.log + per-run worker logs) ([#150](https://github.com/typicalday/owenloop/issues/150)) ([ad95862](https://github.com/typicalday/owenloop/commit/ad9586292b2d977f3c0be3f2f005c537eba03bfc))
* pass consumed inputs to command steps and warn on cwd fallback ([#149](https://github.com/typicalday/owenloop/issues/149)) ([76f0783](https://github.com/typicalday/owenloop/commit/76f0783201eb93b8af8ece4c8910952bec781b61))
* per-crew tier profiles with model and effort resolution ([#140](https://github.com/typicalday/owenloop/issues/140)) ([98d96bb](https://github.com/typicalday/owenloop/commit/98d96bbeaf3e17e0aa097389b766248f78e87451))
* route agent orders by composed capability instead of model tiers ([#152](https://github.com/typicalday/owenloop/issues/152)) ([a48068b](https://github.com/typicalday/owenloop/commit/a48068b547e16d1db763e3bc739c8277ae1fb628))
* routing modifiers, capability composition, and escalation in the engine ([#151](https://github.com/typicalday/owenloop/issues/151)) ([6d440a9](https://github.com/typicalday/owenloop/commit/6d440a951bc15bd961e4004c4652f6e87c88560c))


### Bug Fixes

* brake a shift step on worker failure, not on dispatch count ([#146](https://github.com/typicalday/owenloop/issues/146)) ([2b4c0c6](https://github.com/typicalday/owenloop/commit/2b4c0c657173c114377daa432b878a8dd12d0c05))
* distinguish a corrupt session record from a schema-invalid one ([#145](https://github.com/typicalday/owenloop/issues/145)) ([c65416b](https://github.com/typicalday/owenloop/commit/c65416b523efa5784a2e8f173ac44bd6b77435b0))
* issue a retry-safe owed target version so producer submits can sign ([#143](https://github.com/typicalday/owenloop/issues/143)) ([1a27f65](https://github.com/typicalday/owenloop/commit/1a27f65eb2abdba50f52931fd08c99ae3b3d2df6))
* measure escalation.after against the highest per-produce maxAttempts ([#153](https://github.com/typicalday/owenloop/issues/153)) ([0d654f9](https://github.com/typicalday/owenloop/commit/0d654f9e593ecdbc10a50cad8f59a5a73036016f))
* normalize a JSON-string submit value before signing it ([#147](https://github.com/typicalday/owenloop/issues/147)) ([2f67b12](https://github.com/typicalday/owenloop/commit/2f67b12453631ca9425ea66050eeb9afbbd32817))
* read the capability payloads under the hub's own field names ([#142](https://github.com/typicalday/owenloop/issues/142)) ([eb53609](https://github.com/typicalday/owenloop/commit/eb536093f4202afdd491269e7aab07bb60e21a1f))
* stop the agent-run MCP hold child from releasing its parent's claim ([#144](https://github.com/typicalday/owenloop/issues/144)) ([4b46fa8](https://github.com/typicalday/owenloop/commit/4b46fa84c15074924a937ff0954ee967bf4a1523))

## [0.5.1](https://github.com/typicalday/owenloop/compare/v0.5.0...v0.5.1) (2026-08-12)


### Features

* add bundle runtime compatibility requirements ([#137](https://github.com/typicalday/owenloop/issues/137)) ([6a241a3](https://github.com/typicalday/owenloop/commit/6a241a34f516da820e1dda5fd6953c28993ea1f5))
* add CLI/plugin compatibility checks ([#109](https://github.com/typicalday/owenloop/issues/109)) ([8f0b0b9](https://github.com/typicalday/owenloop/commit/8f0b0b9c2f8179ac316772fcbf61d5efe4fa9019))
* add command payload and judge reject transport ([#126](https://github.com/typicalday/owenloop/issues/126)) ([847a1fa](https://github.com/typicalday/owenloop/commit/847a1fabdd41ba7a021b967ba0c55e5f25526bb5))
* add deterministic workflow bundles ([#106](https://github.com/typicalday/owenloop/issues/106)) ([dfc598b](https://github.com/typicalday/owenloop/commit/dfc598b1ecf040d4c635cdb52443bdb0191f398b))
* add enrollment chain validation, attenuation, and revocation ([#117](https://github.com/typicalday/owenloop/issues/117)) ([2bc10c8](https://github.com/typicalday/owenloop/commit/2bc10c8226fe4960e9655e3672ebd0a17a7ed512))
* add signed origin records for published bundles ([#119](https://github.com/typicalday/owenloop/issues/119)) ([a5fbd8f](https://github.com/typicalday/owenloop/commit/a5fbd8fd5b5cec199e3028e8784a13662dcae58e))
* add signed submission records ([#121](https://github.com/typicalday/owenloop/issues/121)) ([f171227](https://github.com/typicalday/owenloop/commit/f171227a8ca1bf4f4f0c84edecf482c245ab203e))
* add signed workflow bundle publication ([#112](https://github.com/typicalday/owenloop/issues/112)) ([224f7a8](https://github.com/typicalday/owenloop/commit/224f7a834c747d954d1cf77316f0066e5252f09e))
* add SSHSIG signing, DSSE envelopes, and principal keys ([#102](https://github.com/typicalday/owenloop/issues/102)) ([5125545](https://github.com/typicalday/owenloop/commit/51255459ac21012365b6984d444efc0ae51dfa15))
* add v2 multi-workflow delivery bundles ([#127](https://github.com/typicalday/owenloop/issues/127)) ([26a59d7](https://github.com/typicalday/owenloop/commit/26a59d7bb9728fd4936d8d4eb2b2bb158983ff89))
* converge Claude Code and Codex plugins ([#113](https://github.com/typicalday/owenloop/issues/113)) ([1c6623d](https://github.com/typicalday/owenloop/commit/1c6623dff9649a4311382fa34c4bc6ac489a4f9f))
* enforce harness policy ([4f8796f](https://github.com/typicalday/owenloop/commit/4f8796f6415a486aad92725eec842d8a22e504f8))
* enforce local workflow instruction resolution ([#111](https://github.com/typicalday/owenloop/issues/111)) ([c5827d7](https://github.com/typicalday/owenloop/commit/c5827d7dd248ebc49a3a199dd8f1231249f280b5))
* enforce workflow origin policy at install and execution ([#122](https://github.com/typicalday/owenloop/issues/122)) ([d91e881](https://github.com/typicalday/owenloop/commit/d91e881583efabbe1efe3427d3fc69fd20f1d6fc))
* enforce workflow publication trust at install and execution ([#114](https://github.com/typicalday/owenloop/issues/114)) ([3b0d931](https://github.com/typicalday/owenloop/commit/3b0d931f6b37ca48b6c50a5b33a8b461e3410b8b))
* expose installed bundle assets to workers ([#125](https://github.com/typicalday/owenloop/issues/125)) ([2c8b498](https://github.com/typicalday/owenloop/commit/2c8b4981c1a395b78205c8b076893ac3efa4416f))
* expose run identity to command children ([#131](https://github.com/typicalday/owenloop/issues/131)) ([e7e18c1](https://github.com/typicalday/owenloop/commit/e7e18c1a84ce772fac80dfb493f267d7fbd8cde2))
* freeze launch wire contracts ([#110](https://github.com/typicalday/owenloop/issues/110)) ([571a8f9](https://github.com/typicalday/owenloop/commit/571a8f90532d90e3db786890885d31d3446edf21))
* reference-mode orders — instructions resolve by defDigest (WP-B1) ([#101](https://github.com/typicalday/owenloop/issues/101)) ([5e4071e](https://github.com/typicalday/owenloop/commit/5e4071ee5e56753cbcc330ac3c0b749518355ffc))
* register signed machine enrollments ([#116](https://github.com/typicalday/owenloop/issues/116)) ([25ef244](https://github.com/typicalday/owenloop/commit/25ef2442de6277001c24b9e375513bfcb20a0ef1))
* resolve agent model tiers and retry escalation ([#128](https://github.com/typicalday/owenloop/issues/128)) ([3098494](https://github.com/typicalday/owenloop/commit/3098494f2d34c3abdbe7ae2adee0deb73156f9b8))
* resolve CAS bundle workflows through calls: ([#130](https://github.com/typicalday/owenloop/issues/130)) ([444b868](https://github.com/typicalday/owenloop/commit/444b868f50b37e2e377976a935bf17ea60fe6190))
* ship Claude Code plugin pack ([#104](https://github.com/typicalday/owenloop/issues/104)) ([a76bea7](https://github.com/typicalday/owenloop/commit/a76bea789eaa78599b8ed23f590f5f559b907279))
* ship the Codex plugin tree and launch the plugin MCP server from PATH ([#107](https://github.com/typicalday/owenloop/issues/107)) ([d165d28](https://github.com/typicalday/owenloop/commit/d165d284d125304321b3c5d10a304cc3d606e0e3))
* support dynamic workdirs from consumed artifacts ([#129](https://github.com/typicalday/owenloop/issues/129)) ([6c4ada1](https://github.com/typicalday/owenloop/commit/6c4ada1478e4a2c1468c1565a6542ae3936ac383))
* two-level content-addressed workflow store with .wnlp bundle installs ([#103](https://github.com/typicalday/owenloop/issues/103)) ([029d06c](https://github.com/typicalday/owenloop/commit/029d06cfebcad2aeff20350a0f9c83402ede1b3a))
* verify admin-signed org policy floors and merge them as a strictness floor ([#120](https://github.com/typicalday/owenloop/issues/120)) ([da381b3](https://github.com/typicalday/owenloop/commit/da381b36d160de02a967926da71a6da6c19b21b8))
* verify consumed artifact values and producer enrollment at the driver boundary ([#123](https://github.com/typicalday/owenloop/issues/123)) ([9629d14](https://github.com/typicalday/owenloop/commit/9629d1444e5576629336dfbc31dcc3d1b0297a4c))


### Bug Fixes

* allow packaged plugins through npm publish gate ([#139](https://github.com/typicalday/owenloop/issues/139)) ([ef83b67](https://github.com/typicalday/owenloop/commit/ef83b67c5f491783c9d88b2f3fa0fa0c4ef2c582))
* inherit producer policy in native judges ([152eee1](https://github.com/typicalday/owenloop/commit/152eee148b1d269b45f5bb2ef4fae92efe830007))
* lock plugin manifest versions to package ([#108](https://github.com/typicalday/owenloop/issues/108)) ([8c2a93e](https://github.com/typicalday/owenloop/commit/8c2a93ea9f92293ac06c578d54384c381dd52f42))
* make hosted Shift delivery reliable ([#132](https://github.com/typicalday/owenloop/issues/132)) ([a8e3fc3](https://github.com/typicalday/owenloop/commit/a8e3fc318d581cb858b81d627d6b237ae8c9c757))
* resolve publishing hubs without project bindings ([#133](https://github.com/typicalday/owenloop/issues/133)) ([15795fd](https://github.com/typicalday/owenloop/commit/15795fda0f3c4835aacaeb0e905bfb1495ac2783))
* resolve the MCP hub origin from config instead of enumerating the credential store ([#118](https://github.com/typicalday/owenloop/issues/118)) ([07c140d](https://github.com/typicalday/owenloop/commit/07c140db6ba7169cba68eb09034dc23c70fdba28))
* select workflow versions deterministically ([#138](https://github.com/typicalday/owenloop/issues/138)) ([85e17c1](https://github.com/typicalday/owenloop/commit/85e17c149a1181ba745fd701d6a46be9dfcf5d05))

## [0.5.0](https://github.com/typicalday/owenloop/compare/v0.4.1...v0.5.0) (2026-08-04)


### ⚠ BREAKING CHANGES

* **cli:** fold owenwork execution CLI into owenloop work ([#91](https://github.com/typicalday/owenloop/issues/91))
* **cli:** `owenloop binding rm` now requires a `<pool>` argument (`owenloop binding rm <label> <pool>`), and both `binding new` and `binding rm` print new stdout shapes. `binding new` no longer reports `previousPool`; scripts that read it must use `alreadyBound` / `boundPoolCount` instead. The CLI now requires a hub serving `add_label_binding` and `remove_label_binding`.

### Features

* add durable shift daemon ([#92](https://github.com/typicalday/owenloop/issues/92)) ([2c68808](https://github.com/typicalday/owenloop/commit/2c6880891d904067071904a3cfda8461ffc2587d))
* **cli,mcp:** selectable scopes for agent-identity minting ([#83](https://github.com/typicalday/owenloop/issues/83)) ([f9b7a55](https://github.com/typicalday/owenloop/commit/f9b7a559e9ab8f27bdaf15cf26dd6dcc8968c6a4))
* **cli:** fold owenwork execution CLI into owenloop work ([#91](https://github.com/typicalday/owenloop/issues/91)) ([1ed865a](https://github.com/typicalday/owenloop/commit/1ed865ae6d03cbb176d81e26f2ecce60a5cebd1c))
* **cli:** migrate binding commands to many-to-many label bindings ([6ba3cc2](https://github.com/typicalday/owenloop/commit/6ba3cc254f8874f8cb734d596b1b6d267c4b5946))
* **cli:** owenloop binding new|rm|list — label→pool bindings + author docs ([#85](https://github.com/typicalday/owenloop/issues/85)) ([c561861](https://github.com/typicalday/owenloop/commit/c561861c208d96d576997939e33063db8de1670b))
* **cli:** owenloop pool new|rm|list, pool member add|rm ([#88](https://github.com/typicalday/owenloop/issues/88)) ([8ad5fab](https://github.com/typicalday/owenloop/commit/8ad5fabc454650fed6f006b8b3b55d001d102d85))
* **mcp:** add pool tools (list_pools/create_pool/add_pool_member/remove_pool_member) ([#89](https://github.com/typicalday/owenloop/issues/89)) ([be2d667](https://github.com/typicalday/owenloop/commit/be2d6678d7da6de14bdb1a90f99c5077f1b95c86))


### Bug Fixes

* **cli:** unify add/push/check's definite-defect predicate via shared helper ([#81](https://github.com/typicalday/owenloop/issues/81)) ([0a43b99](https://github.com/typicalday/owenloop/commit/0a43b99bf3f7b615d74fe4f3780b775adf8c12a8))
* correct three vocabulary defects found in post-merge audit ([b43f5f6](https://github.com/typicalday/owenloop/commit/b43f5f696d74e35244ed7a355dcf106ad386f53b))
* **mcp:** sync presence_ping/list_conductors doc-text with hub behavior (W9.4) ([#87](https://github.com/typicalday/owenloop/issues/87)) ([72fc488](https://github.com/typicalday/owenloop/commit/72fc488c2fab055e64951482ff625483bdb927f1))
* repair and promote compile-dev-playbook, drop stray FUNDING.yml ([#99](https://github.com/typicalday/owenloop/issues/99)) ([7c78094](https://github.com/typicalday/owenloop/commit/7c780945841eb41467d508cac864b3262d5a8f38))

## [0.4.1](https://github.com/typicalday/owenloop/compare/v0.4.0...v0.4.1) (2026-07-22)


### Features

* **check:** default seedOwed inputs to assumed-provided, add --strict-inputs ([#80](https://github.com/typicalday/owenloop/issues/80)) ([1a0891f](https://github.com/typicalday/owenloop/commit/1a0891f280c5d0ccb942cb29ad734480238d652d))
* **check:** split dead steps into structurally-dead vs unreached-within-bounds ([#77](https://github.com/typicalday/owenloop/issues/77)) ([f7efb10](https://github.com/typicalday/owenloop/commit/f7efb10f922ea5a0baf04df839ce36fd0c626e82))
* **check:** split EXPECTED stall states from TRUE deadlocks in owenloop check ([#78](https://github.com/typicalday/owenloop/issues/78)) ([5933a67](https://github.com/typicalday/owenloop/commit/5933a67eeee9e654d3e4ba4c48854f6ef04b83b0))
* **cli:** agent new — mint an agent token into the credential store ([#75](https://github.com/typicalday/owenloop/issues/75)) ([f115cb9](https://github.com/typicalday/owenloop/commit/f115cb9739be28e29de5a7e1debd1155e4ab4a9f))
* **cli:** owenloop setup + doctor — shipped auth/setup experience (O4) ([#79](https://github.com/typicalday/owenloop/issues/79)) ([9a10d9a](https://github.com/typicalday/owenloop/commit/9a10d9ac618b6f31a5db5c106e3ae91bf44a3c6d))
* **defs:** flag silently-dead reduce and evaluator steps in validateDef ([#73](https://github.com/typicalday/owenloop/issues/73)) ([84c81f4](https://github.com/typicalday/owenloop/commit/84c81f46197792fe741bff7d74f5e30a537598d7))
* **hub:** credential write API + concurrency-safe OAuth refresh ([#71](https://github.com/typicalday/owenloop/issues/71)) ([9514571](https://github.com/typicalday/owenloop/commit/95145718492882cfd1088d540f54d639773e82a7))
* **mcp:** `owenloop mcp` stdio control-plane server (O2) ([#76](https://github.com/typicalday/owenloop/issues/76)) ([0daa66c](https://github.com/typicalday/owenloop/commit/0daa66c5fd32a64a40ab08ba9b393b77350fb91c))


### Bug Fixes

* **engine:** distinguish absent-from-fingerprint vs moved-version in born-reject reasons ([#74](https://github.com/typicalday/owenloop/issues/74)) ([1567b80](https://github.com/typicalday/owenloop/commit/1567b807accc11a71eb9f2cfd7930224577a67a0))

## [0.4.0](https://github.com/typicalday/owenloop/compare/v0.3.1...v0.4.0) (2026-07-21)


### ⚠ BREAKING CHANGES

* `Keychain` methods take `(service, account)`, the `readStoredCredential` options argument is required and must carry a principal, and credentials stored under the previous keying are not read. There is deliberately no migration path — re-run `owenloop login`.

### Features

* **hub:** optional external command for hub credentials ([#69](https://github.com/typicalday/owenloop/issues/69)) ([bd52654](https://github.com/typicalday/owenloop/commit/bd526545983e055a479be2f93e1e644a2ee37131))
* principal-namespaced credential slots for hub credentials ([#68](https://github.com/typicalday/owenloop/issues/68)) ([253174f](https://github.com/typicalday/owenloop/commit/253174f33d51f90f1e051e85ff21a15b4d11e031))
* **store:** export read-only credential surface (readStoredCredential) ([#66](https://github.com/typicalday/owenloop/issues/66)) ([ed43efd](https://github.com/typicalday/owenloop/commit/ed43efdc7f305ca231f35f251c9d13886898d41a))

## [0.3.1](https://github.com/typicalday/owenloop/compare/v0.3.0...v0.3.1) (2026-07-17)


### Bug Fixes

* **ci:** make pack manifest test robust to npm 12 pack --json schema ([#64](https://github.com/typicalday/owenloop/issues/64)) ([25f556d](https://github.com/typicalday/owenloop/commit/25f556df13260a487a182695b3bf38483faccb03))

## [0.3.0](https://github.com/typicalday/owenloop/compare/v0.2.1...v0.3.0) (2026-07-17)


### Features

* **add:** offline crash-recovery via add --recover ([#63](https://github.com/typicalday/owenloop/issues/63)) ([17b1842](https://github.com/typicalday/owenloop/commit/17b1842cd1e2c079ffe6e832c6cbef21e935c5d5))
* CLI adopts hub parity — whoami-verified auth, server-truth push diff ([#27](https://github.com/typicalday/owenloop/issues/27)) ([e882c70](https://github.com/typicalday/owenloop/commit/e882c7065dcbd91647fce4cd508748fd6700967b))
* deep tick drives calls: children; surface child stalls on parent status ([#20](https://github.com/typicalday/owenloop/issues/20)) ([b1cc889](https://github.com/typicalday/owenloop/commit/b1cc88935be32429b73d6b1dd123aafab0490cf3))
* **defs:** auto-discover add-installed workflow defs by default ([#62](https://github.com/typicalday/owenloop/issues/62)) ([cd2d62b](https://github.com/typicalday/owenloop/commit/cd2d62b7b6319c3d51241d2ad488996da394d0ff))
* **hub:** transport + OAuth origin policy, strict push responses (SEC-2/4, REL-9/10) ([#33](https://github.com/typicalday/owenloop/issues/33)) ([2f5e999](https://github.com/typicalday/owenloop/commit/2f5e999d0a7eed9260b42e813681f9fcd855f3f7))
* owenloop add &lt;owner&gt;/&lt;repo&gt;[[@ref](https://github.com/ref)] -- install workflow defs from GitHub ([#23](https://github.com/typicalday/owenloop/issues/23)) ([a74ea1c](https://github.com/typicalday/owenloop/commit/a74ea1cc63f0563e3d6a78d7588251280d27e4cc))
* owenloop login/connect/push/logout — hub onboarding for the CLI ([#24](https://github.com/typicalday/owenloop/issues/24)) ([bedf856](https://github.com/typicalday/owenloop/commit/bedf856c7a5494ea6f16b3d6f39347790198c784))
* persist issued order packet at claim; add 'owenloop order' read verb ([#30](https://github.com/typicalday/owenloop/issues/30)) ([f77de53](https://github.com/typicalday/owenloop/commit/f77de539db7626f6df9bb5ea7b2a13cc0976a76b))
* re-home hashDefForHub into hub module, add core/hub boundary lint (0.3.0) ([#29](https://github.com/typicalday/owenloop/issues/29)) ([61f50bc](https://github.com/typicalday/owenloop/commit/61f50bc22adae57a966e0edcd9b33d88931d5010))
* retain immutable artifact history ([#32](https://github.com/typicalday/owenloop/issues/32)) ([e0dc624](https://github.com/typicalday/owenloop/commit/e0dc624ec79435fc87b2ba82b9fd549687fd5bb7))
* validate in-memory def sets + hard deep-tick call-depth bound (REL-4) ([#35](https://github.com/typicalday/owenloop/issues/35)) ([ad3564b](https://github.com/typicalday/owenloop/commit/ad3564bdc446d6e228e5ef083464997b9ad668b9))
* worker-label claim filter and per-step max-lease clamp ([#31](https://github.com/typicalday/owenloop/issues/31)) ([0345044](https://github.com/typicalday/owenloop/commit/034504407fa8b2182b5ada02a3860f6f791d9888))


### Bug Fixes

* **add:** atomic, collision-free, validated installs (REL-1/REL-2/REL-3) ([#40](https://github.com/typicalday/owenloop/issues/40)) ([7904446](https://github.com/typicalday/owenloop/commit/7904446c0175bba61a55ead6d52b1a0c725c4e38))
* **add:** correct recovery guidance in the park double-fault error message ([#57](https://github.com/typicalday/owenloop/issues/57)) ([571824e](https://github.com/typicalday/owenloop/commit/571824ef3b53abcd38ae6994923cc290a9f56e8c))
* **add:** crash-recovery journal so an interrupted install rolls forward or back to a consistent state ([#56](https://github.com/typicalday/owenloop/issues/56)) ([79aa875](https://github.com/typicalday/owenloop/commit/79aa8752fc024a6641cee35e50bf2d32947913fd))
* **add:** make directory commit + lockfile write one recoverable operation ([#46](https://github.com/typicalday/owenloop/issues/46)) ([7c43fef](https://github.com/typicalday/owenloop/commit/7c43fef6dc698a65b5e4f533dd42cf91f42d84fa))
* **add:** park old-name dir inside the rollback envelope; stop cleanup masking rename error ([#48](https://github.com/typicalday/owenloop/issues/48)) ([74bea2b](https://github.com/typicalday/owenloop/commit/74bea2b0ff2136d627c0e69a16b64a8b85d20b48))
* atomic child creation and transactional, order-checked store open (REL-5) ([#37](https://github.com/typicalday/owenloop/issues/37)) ([59119d2](https://github.com/typicalday/owenloop/commit/59119d276080946690182b0971e2f281d5783fa4))
* **calls:** atomic fresh-snapshot child provision (C2 creation-side isolation) ([#59](https://github.com/typicalday/owenloop/issues/59)) ([e6e951c](https://github.com/typicalday/owenloop/commit/e6e951ca5dc51730c0bc16abceef24560e602edf))
* CLI nits from PR [#25](https://github.com/typicalday/owenloop/issues/25) review — NaN flag guard, timeout message, stale comment ([#26](https://github.com/typicalday/owenloop/issues/26)) ([e438dcb](https://github.com/typicalday/owenloop/commit/e438dcb7b9709dcd31338565172caebeede5e5d9))
* **cli:** reject unknown options before any side effect ([#60](https://github.com/typicalday/owenloop/issues/60)) ([73fea0c](https://github.com/typicalday/owenloop/commit/73fea0cd485f0965b517dd12cdbd1ef3a793b3b6))
* credential backend authority, hub/auth deadlines, atomic symlink-refusing writes (REL-6/REL-7/SEC-3) ([#39](https://github.com/typicalday/owenloop/issues/39)) ([f71853b](https://github.com/typicalday/owenloop/commit/f71853b0893415c8d578b847262180a5b8d861b1))
* **engine:** atomic snapshot-and-commit for maintainCalls machine-green (cross-connection stale publish) ([#52](https://github.com/typicalday/owenloop/issues/52)) ([a496620](https://github.com/typicalday/owenloop/commit/a496620f1d79ae673327922f30a5c52062c9f439))
* **engine:** guard deep-tick calls: descent against cross-connection races ([#61](https://github.com/typicalday/owenloop/issues/61)) ([6867beb](https://github.com/typicalday/owenloop/commit/6867beb606c8c9a521c920e898384d67bdf0386f))
* **engine:** make max-lease cap opt-in; distinguish reap reasons (REL-8) ([#38](https://github.com/typicalday/owenloop/issues/38)) ([074fb5e](https://github.com/typicalday/owenloop/commit/074fb5e6a58248d172320fdf38f22418a13fe6b4))
* guard status child summary against unresolvable child def; test dueAt min-fold ([#22](https://github.com/typicalday/owenloop/issues/22)) ([cb7ccd2](https://github.com/typicalday/owenloop/commit/cb7ccd2404f7477ed38d596321ec032c2e3756b5))
* hub CLI hardening — portable push hash, boolean-flag parse, login timeout ([#25](https://github.com/typicalday/owenloop/issues/25)) ([c36e1b6](https://github.com/typicalday/owenloop/commit/c36e1b6d67a425c0af42b99b705e603f68aaad46))
* **security:** contain bodyFile resolution and bound archive extraction in add (SEC-1) ([#34](https://github.com/typicalday/owenloop/issues/34)) ([6d8ccfa](https://github.com/typicalday/owenloop/commit/6d8ccfac2cc92164fe6f0548a038423d983e2ca9))
* **security:** enforce response-size caps during download with a bounded streaming reader ([#54](https://github.com/typicalday/owenloop/issues/54)) ([47f8096](https://github.com/typicalday/owenloop/commit/47f8096cec701204094009421cde48ae4f3694e6))
* **security:** fail closed on uncorroborated add.journal crash recovery ([#58](https://github.com/typicalday/owenloop/issues/58)) ([d9a1890](https://github.com/typicalday/owenloop/commit/d9a1890d1933d274cf1b77c6f5e7f4e38f921c2a))
* **security:** ownership-token install lock with liveness-aware stale reclamation ([#55](https://github.com/typicalday/owenloop/issues/55)) ([647d008](https://github.com/typicalday/owenloop/commit/647d00893ef6f023c6d4126ce96ef230ea97b15f))
* **security:** refuse a symlinked .owenloop and default defs dir in add (SEC-3) ([#53](https://github.com/typicalday/owenloop/issues/53)) ([5bc96b1](https://github.com/typicalday/owenloop/commit/5bc96b17cf6fec6b771fbfc955af7443852afa79))
* **security:** refuse a symlinked default state.db and its SQLite sidecars (SEC-3 file-level) ([#49](https://github.com/typicalday/owenloop/issues/49)) ([0a54a2f](https://github.com/typicalday/owenloop/commit/0a54a2fa4eb153f9de7d05a21cf5211fba3b76a0))
* **security:** refuse a symlinked project .owenloop on state writes (SEC-3) ([#47](https://github.com/typicalday/owenloop/issues/47)) ([033bdef](https://github.com/typicalday/owenloop/commit/033bdef7c54b331aae28b0b0c47e5f4c6662dc0d))
* **security:** refuse HTTP redirects on all hub/auth requests ([#50](https://github.com/typicalday/owenloop/issues/50)) ([70617bc](https://github.com/typicalday/owenloop/commit/70617bc4e188339c39a12b5d1bc7df4c1cfcaea1))
* **security:** validate and contain installed.json paths before any filesystem operation ([#51](https://github.com/typicalday/owenloop/issues/51)) ([4496aa5](https://github.com/typicalday/owenloop/commit/4496aa5ea8573f6cec3277ffbc26f4b45e4dfbf9))
* **store:** deterministic legacy-child lookup + structural artifact change-detection ([#45](https://github.com/typicalday/owenloop/issues/45)) ([2350793](https://github.com/typicalday/owenloop/commit/235079347fc6d7cccc9c12da214ebdaab6cc36ae))

## [0.2.1](https://github.com/typicalday/owenloop/compare/v0.2.0...v0.2.1) (2026-07-04)


### Bug Fixes

* auto-skip submitted group siblings to prevent permanent wedge ([#15](https://github.com/typicalday/owenloop/issues/15)) ([484aea2](https://github.com/typicalday/owenloop/commit/484aea20d682196574b5c8c7da35bfd3e10619d3))
* catch child schema refusals as debts and version-pin the calls: mirror ([#16](https://github.com/typicalday/owenloop/issues/16)) ([500cce7](https://github.com/typicalday/owenloop/commit/500cce7152023391c19393ee5dcb18d802a6b2e8))
* close three commit-side verb guard gaps (F3, F5, F7) ([#11](https://github.com/typicalday/owenloop/issues/11)) ([fbcc777](https://github.com/typicalday/owenloop/commit/fbcc77700fefcf66f287e5e903ad7c03e9b59b64))
* refuse emit after the collection seal has greened (§11.1, F6) ([#17](https://github.com/typicalday/owenloop/issues/17)) ([cd963cf](https://github.com/typicalday/owenloop/commit/cd963cf9296504dc0278f9fa68d097a60e318c0f))
* ship src/ in the npm files allowlist ([#13](https://github.com/typicalday/owenloop/issues/13)) ([20ffcea](https://github.com/typicalday/owenloop/commit/20ffcea9132610203ef9da3cfa147990ad157ca9))

## [0.2.0](https://github.com/typicalday/owenloop/compare/v0.1.1...v0.2.0) (2026-07-04)


### Features

* per-produce override of maxAttempts / maxSchemaFailures ([#8](https://github.com/typicalday/owenloop/issues/8)) ([3285720](https://github.com/typicalday/owenloop/commit/32857203d0b587077733110f1231b272e39fed83))


### Bug Fixes

* eligibleFirings never offers a firing groupCasCheck will refuse ([#9](https://github.com/typicalday/owenloop/issues/9)) ([024b78f](https://github.com/typicalday/owenloop/commit/024b78f61094ba1fbce274ffa9d331a48fdc972f))

## [0.1.1](https://github.com/typicalday/owenloop/compare/v0.1.0...v0.1.1) (2026-07-04)


### Bug Fixes

* keep release-please tags as vX.Y.Z, not owenloop-vX.Y.Z ([#3](https://github.com/typicalday/owenloop/issues/3)) ([d5e9c37](https://github.com/typicalday/owenloop/commit/d5e9c37344f459a18a21f513a7898382a9ffac76))

## [0.1.0] — Unreleased

First public release.

### Added

- **Debt-driven dataflow engine.** Steps fire on what they owe their live inputs,
  not on a status flag; the graph re-derives eligibility from current artifact
  values and knows when it has settled. Pure model (`model.ts`) split from the
  imperative shell (`engine.ts`).
- **`node:sqlite` persistence** in WAL mode with commit-fingerprint compare-and-swap.
  No native dependencies — the store is a thin typed wrapper over the Node built-in.
- **CLI** (`npx owenloop`) — create, tick/run, status, and graph rendering
  (DOT / Mermaid) over a workflow database.
- **Programmatic API** — `createEngine`, `Engine`, `Store`, definition loading
  (`loadDefs`, `parseDef`, `buildDef`, `validateDef`, `lintDef`), graph/trace
  builders, and `modelCheck` for bounded reachability.
- **Engine-version contract (design §27).** A definition may declare the engine
  version it targets (`engine:` key, defaults to 1). A def requiring a newer
  engine than this release supports is rejected with an upgrade message, so
  future format changes fail loud rather than silent. The supported version is
  exported as `SUPPORTED_ENGINE_VERSION` for preflight checks.
- **Opaque `x:` extension key** at the definition and step level — a validated
  map whose contents the engine never interprets, reserved for downstream
  tooling. It round-trips verbatim.
- **JSON Schema validation** of artifact values via `@cfworker/json-schema`.

### Notes

- Requires **Node ≥ 22.13.0** (where `node:sqlite` is available unflagged).
- The package ships compiled JavaScript plus type declarations (`dist/`); it does
  not ship TypeScript source, because Node cannot type-strip files under
  `node_modules`.
- Licensed under **Apache-2.0**.

[0.1.0]: https://github.com/typicalday/owenloop/releases/tag/v0.1.0
