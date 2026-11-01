# v3.17.1 合并：content 冲突分块清单

> 自动生成。数据源：`git diff --numstat --no-renames 3c5b2276 HEAD|origin/main`、
> `git -c diff.renameLimit=50000 diff --name-status -M 3c5b2276 origin/main`、
> `git merge-tree --write-tree --name-only --messages origin/main HEAD`。
> 注意：默认 renameLimit 会跳过检测，把上游重命名误判成删除；本清单用 50000 重算。

## 分类统计（共 218）

| 类型                               | 数量 | 处理基线               |
| ---------------------------------- | ---- | ---------------------- |
| 上游重命名、我方改旧路径           | 0    | 搬迁合并到新路径       |
| 上游重命名目标（我方改动在旧路径） | 35   | 以新文件为底 + 回放    |
| 我方未触碰                         | 0    | theirs 为底            |
| 上游未触碰                         | 0    | ours 为底              |
| 我方改动占优（≥3×）                | 45   | ours 为底              |
| 上游改动占优（≥3×）                | 43   | theirs 为底 + 回放我方 |
| 双方改动相当                       | 95   | 三方逐段               |

## B1 root/toolchain（8）

| 文件                                                                | ours      | theirs   | 处理基线               | 备注 |
| ------------------------------------------------------------------- | --------- | -------- | ---------------------- | ---- |
| `architecture-policy.yaml`                                          | +508/-20  | +614/-12 | 三方逐段               |      |
| `scripts/audit-conversation-session-case-coverage.mjs`              | +148/-431 | +4/-4    | ours 为底              |      |
| `AGENTS.md`                                                         | +93/-25   | +15/-15  | ours 为底              |      |
| `.agents/skills/architecture-governance/references/rule-catalog.md` | +15/-15   | +15/-15  | 三方逐段               |      |
| `package.json`                                                      | +7/-3     | +20/-12  | theirs 为底 + 回放我方 |      |
| `NOTICE.md`                                                         | +18/-18   | +1/-1    | ours 为底              |      |
| `.husky/pre-push`                                                   | +9/-2     | +2/-3    | 三方逐段               |      |
| `.vscode/settings.json`                                             | +1/-1     | +3/-2    | 三方逐段               |      |

## B2 shared/base（4）

| 文件                                               | ours    | theirs | 处理基线  | 备注 |
| -------------------------------------------------- | ------- | ------ | --------- | ---- |
| `packages/shared/src/zcode-protocol-v4/command.ts` | +55/-45 | +11/-7 | ours 为底 |      |
| `packages/shared/src/workspace-hook-digest.ts`     | +81/-26 | +6/-0  | ours 为底 |      |
| `packages/shared/src/workspace-hook-config.ts`     | +72/-24 | +4/-0  | ours 为底 |      |
| `packages/shared/src/zcode-protocol-v4/apply.ts`   | +4/-14  | +4/-2  | ours 为底 |      |

## B3 contracts（5）

| 文件                                                                   | ours     | theirs | 处理基线  | 备注 |
| ---------------------------------------------------------------------- | -------- | ------ | --------- | ---- |
| `apps/zcode-cli/packages/contracts/src/hooks/index.ts`                 | +307/-16 | +18/-0 | ours 为底 |      |
| `apps/zcode-cli/packages/contracts/src/interfaces/subagent.port.ts`    | +58/-3   | +9/-1  | ours 为底 |      |
| `apps/zcode-cli/packages/contracts/src/hooks/workspace-hook-trust.ts`  | +40/-18  | +5/-1  | ours 为底 |      |
| `apps/zcode-cli/packages/contracts/src/tools/send-message.ts`          | +21/-2   | +26/-3 | 三方逐段  |      |
| `apps/zcode-cli/packages/contracts/tests/workspace-hook-trust.test.ts` | +25/-1   | +3/-1  | ours 为底 |      |

## B4 core（31）

| 文件                                                                           | ours      | theirs    | 处理基线               | 备注 |
| ------------------------------------------------------------------------------ | --------- | --------- | ---------------------- | ---- |
| `apps/zcode-cli/packages/core/src/subagent/runner.ts`                          | +987/-147 | +197/-99  | ours 为底              |      |
| `apps/zcode-cli/packages/core/tests/runtime-compact.test.ts`                   | +182/-1   | +579/-190 | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/tests/subagent-background.test.ts`               | +539/-22  | +173/-33  | 三方逐段               |      |
| `apps/zcode-cli/packages/core/tests/context-builder.test.ts`                   | +48/-4    | +316/-171 | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/tests/runtime-trace.test.ts`                     | +24/-4    | +330/-140 | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/tool/executor/background-tasks.ts`           | +36/-7    | +59/-348  | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/tests/tool-contracts.test.ts`                    | +121/-22  | +181/-62  | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/runtime/methods/subagent.ts`                 | +128/-55  | +116/-80  | 三方逐段               |      |
| `apps/zcode-cli/packages/core/tests/read-file-state-hydrator.test.ts`          | +8/-3     | +250/-24  | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/agent/read-file-state-hydrator.ts`           | +35/-42   | +92/-93   | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/subagent/completion-notification.ts`         | +145/-14  | +58/-26   | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/tool/handlers/send-message.ts`               | +190/-19  | +21/-4    | ours 为底              |      |
| `apps/zcode-cli/packages/core/src/agent/session-history-hydrator.ts`           | +46/-1    | +155/-27  | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/context/sections/env-info.ts`                | +30/-1    | +158/-35  | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts`                | +54/-2    | +97/-57   | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts`                    | +77/-0    | +99/-3    | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/tool/handlers/agent.ts`                      | +123/-9   | +27/-11   | ours 为底              |      |
| `apps/zcode-cli/packages/core/tests/subagent-prompt-assembly.test.ts`          | +17/-3    | +98/-43   | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/runtime/methods/resume.ts`                   | +132/-0   | +15/-5    | ours 为底              |      |
| `apps/zcode-cli/packages/core/src/hooks/runner.ts`                             | +53/-2    | +81/-2    | 三方逐段               |      |
| `apps/zcode-cli/packages/core/tests/runtime-memory-extraction.test.ts`         | +5/-1     | +125/-4   | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/runtime/methods/background-notifications.ts` | +104/-2   | +13/-3    | ours 为底              |      |
| `apps/zcode-cli/packages/core/src/context/dynamic-sections.ts`                 | +17/-13   | +25/-61   | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/runtime/methods/background.ts`               | +19/-18   | +27/-28   | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step.ts`          | +1/-1     | +75/-15   | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/tests/io-boundary.test.ts`                       | +9/-2     | +2/-73    | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/core/src/tool/types.ts`                               | +46/-4    | +30/-0    | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/tool/executor/errors.ts`                     | +10/-1    | +18/-10   | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/runtime/helpers/runtime-tools.ts`            | +24/-8    | +3/-0     | ours 为底              |      |
| `apps/zcode-cli/packages/core/src/tool/handlers/edit.ts`                       | +5/-1     | +8/-4     | 三方逐段               |      |
| `apps/zcode-cli/packages/core/src/context/types.ts`                            | +1/-0     | +8/-4     | theirs 为底 + 回放我方 |      |

## B5 bootstrap/adapters（18）

| 文件                                                                                        | ours      | theirs    | 处理基线               | 备注 |
| ------------------------------------------------------------------------------------------- | --------- | --------- | ---------------------- | ---- |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts`                 | +585/-39  | +178/-132 | 三方逐段               |      |
| `apps/zcode-cli/packages/bootstrap/src/app/create-app.ts`                                   | +406/-231 | +109/-4   | ours 为底              |      |
| `apps/zcode-cli/packages/bootstrap/tests/session-persistence.test.ts`                       | +78/-38   | +110/-466 | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts`                     | +436/-65  | +82/-12   | ours 为底              |      |
| `apps/zcode-cli/packages/adapters/src/context/git-snapshot.ts`                              | +5/-13    | +363/-35  | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/bootstrap/src/app/workflow-concurrency-governor.ts`                | +327/-31  | +47/-7    | ours 为底              |      |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/v4-bridge.ts`                         | +174/-36  | +50/-33   | 三方逐段               |      |
| `apps/zcode-cli/packages/adapters/src/mailbox/index.ts`                                     | +261/-11  | +3/-6     | ours 为底              |      |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-residency.ts`                 | +27/-0    | +172/-9   | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/adapters/src/config/schema.ts`                                     | +138/-16  | +32/-1    | ours 为底              |      |
| `apps/zcode-cli/packages/bootstrap/src/app/session-facade.ts`                               | +10/-4    | +103/-66  | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts`                            | +42/-0    | +94/-9    | 三方逐段               |      |
| `apps/zcode-cli/packages/bootstrap/tests/session-facade.test.ts`                            | +8/-0     | +127/-9   | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/adapters/src/context/index.ts`                                     | +21/-7    | +39/-24   | 三方逐段               |      |
| `apps/zcode-cli/packages/bootstrap/tests/v4-native-commands.test.ts`                        | +29/-0    | +23/-24   | 三方逐段               |      |
| `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/session-flow.ts` | +25/-4    | +17/-12   | 三方逐段               |      |
| `apps/zcode-cli/packages/adapters/src/logging/index.ts`                                     | +3/-3     | +32/-2    | theirs 为底 + 回放我方 |      |
| `apps/zcode-cli/packages/node-repl-host/dist-types/server.d.ts.map`                         | +1/-1     | +1/-1     | 三方逐段               |      |

## B6 services（11）

| 文件                                                         | ours      | theirs    | 处理基线               | 备注 |
| ------------------------------------------------------------ | --------- | --------- | ---------------------- | ---- |
| `packages/services/src/zcode-agent/zcodeAgentService.ts`     | +297/-50  | +868/-220 | theirs 为底 + 回放我方 |      |
| `packages/services/src/mcp-sync/mcpSyncService.ts`           | +55/-169  | +92/-335  | 三方逐段               |      |
| `packages/services/src/settings-sync/settingsSyncService.ts` | +144/-112 | +172/-133 | 三方逐段               |      |
| `packages/services/src/plugin-sync/pluginSyncService.ts`     | +13/-6    | +49/-422  | theirs 为底 + 回放我方 |      |
| `packages/services/src/skill-sync/skillSyncService.ts`       | +7/-5     | +29/-322  | theirs 为底 + 回放我方 |      |
| `packages/services/src/setting/settingService.ts`            | +85/-53   | +66/-1    | 三方逐段               |      |
| `packages/services/src/skills/skillsService.ts`              | +41/-35   | +36/-50   | 三方逐段               |      |
| `packages/services/src/paths.ts`                             | +114/-6   | +17/-0    | ours 为底              |      |
| `packages/services/src/project-storage/contract.ts`          | +2/-0     | +5/-89    | theirs 为底 + 回放我方 |      |
| `packages/services/src/commands/commandsService.ts`          | +9/-8     | +36/-19   | theirs 为底 + 回放我方 |      |
| `packages/services/src/project-storage/CONTRACT.md`          | +5/-1     | +6/-0     | 三方逐段               |      |

## B7 desktop（75）

| 文件                                                                                                                                  | ours     | theirs    | 处理基线                | 备注                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/desktop/src/host/sourceServerConnectionManager.ts`                                                                          | +256/-64 | +538/-127 | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-compact-timeline-projection.test.ts`       | +25/-64  | +163/-670 | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-fork.test.ts`                              | +28/-73  | +135/-368 | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-subagent-model-boundary.json`                  | +201/-24 | +273/-33  | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-r3-terminal.test.ts`                                             | —        | +528/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-r3-terminal.test.ts`；冲突已含我方改动，解完写入新路径                              |
| `packages/desktop/test/e2e/conversation-session/conversation-session-r3-settings-scopes.test.ts`                                      | —        | +485/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-r3-settings-scopes.test.ts`；冲突已含我方改动，解完写入新路径                       |
| `packages/desktop/test/e2e/conversation-session/conversation-session-model-config.test.ts`                                            | —        | +460/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-model-config.test.ts`；冲突已含我方改动，解完写入新路径                             |
| `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-chat-find-refocus.test.ts`                 | +42/-79  | +70/-203  | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-composer-prefix-routing.test.ts`                                 | —        | +371/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-composer-prefix-routing.test.ts`；冲突已含我方改动，解完写入新路径                  |
| `packages/desktop/test/e2e/conversation-session/conversation-session-goal-timeline.test.ts`                                           | —        | +322/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-goal-timeline.test.ts`；冲突已含我方改动，解完写入新路径                            |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-changes-group-responsive-file-summary.json`    | +128/-17 | +155/-18  | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plan-mode-capabilities.test.ts`                                  | —        | +297/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plan-mode-capabilities.test.ts`；冲突已含我方改动，解完写入新路径                   |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-tool-groups-history-restore.json`              | +77/-11  | +192/-16  | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/src/main/appARMSBootstrap.ts`                                                                                       | +105/-93 | +82/-13   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-background-file-diff.test.ts`                                    | —        | +289/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-background-file-diff.test.ts`；冲突已含我方改动，解完写入新路径                     |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plugin-store-try-states.test.ts`                                 | —        | +288/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plugin-store-try-states.test.ts`；冲突已含我方改动，解完写入新路径                  |
| `packages/desktop/test/e2e/conversation-session/conversation-session-webfetch.test.ts`                                                | —        | +276/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-webfetch.test.ts`；冲突已含我方改动，解完写入新路径                                 |
| `packages/desktop/src/main/mcpUserDirectory/index.ts`                                                                                 | +55/-33  | +107/-74  | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-git-review-entry.test.ts`                                        | —        | +267/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-git-review-entry.test.ts`；冲突已含我方改动，解完写入新路径                         |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-goal.json`                                     | +14/-49  | +129/-63  | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/src/main/desktopRemoteSessions.ts`                                                                                  | +171/-10 | +51/-17   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-goal-session-model.test.ts`                                      | —        | +229/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-goal-session-model.test.ts`；冲突已含我方改动，解完写入新路径                       |
| `packages/desktop/test/e2e/conversation-session/conversation-session-subagent-provider-registry-cold-start.test.ts`                   | —        | +223/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-subagent-provider-registry-cold-start.test.ts`；冲突已含我方改动，解完写入新路径    |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plan-mode-mcp-permission.test.ts`                                | —        | +211/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plan-mode-mcp-permission.test.ts`；冲突已含我方改动，解完写入新路径                 |
| `packages/desktop/test/e2e/helpers/conversation-session-tool-diagnostics.ts`                                                          | +37/-67  | +38/-63   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-goal.test.ts`                                                    | —        | +201/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-goal.test.ts`；冲突已含我方改动，解完写入新路径                                     |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plugin-resident-freeze-cold-resume.test.ts`                      | —        | +197/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plugin-resident-freeze-cold-resume.test.ts`；冲突已含我方改动，解完写入新路径       |
| `packages/desktop/test/e2e/conversation-session/conversation-session-ask-user-question-answer-visible.test.ts`                        | —        | +193/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-ask-user-question-answer-visible.test.ts`；冲突已含我方改动，解完写入新路径         |
| `packages/desktop/test/e2e/conversation-session/conversation-session-goal-queue.test.ts`                                              | —        | +192/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-goal-queue.test.ts`；冲突已含我方改动，解完写入新路径                               |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-tool-group-reasoning-visibility-boundary.json` | +60/-10  | +98/-15   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-ssh-remote-task-lifecycle.json`                | +72/-12  | +84/-14   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-goal-interruptions.test.ts`                                      | —        | +169/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-goal-interruptions.test.ts`；冲突已含我方改动，解完写入新路径                       |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plan-directory-order.test.ts`                                    | —        | +156/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plan-directory-order.test.ts`；冲突已含我方改动，解完写入新路径                     |
| `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-compact-auto-actions.test.ts`              | +7/-16   | +51/-82   | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-goal-resume-stale-target.json`                 | +9/-30   | +62/-53   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-subagent-team-scope.json`                      | +53/-6   | +80/-6    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-changes-group-responsive-file-summary.test.ts`                   | —        | +143/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-changes-group-responsive-file-summary.test.ts`；冲突已含我方改动，解完写入新路径    |
| `packages/desktop/test/e2e/conversation-session/conversation-session-running-model-switch-usage.test.ts`                              | —        | +143/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-running-model-switch-usage.test.ts`；冲突已含我方改动，解完写入新路径               |
| `packages/desktop/test/e2e/conversation-session/conversation-session-tool-stage-grouping-live-transition.test.ts`                     | —        | +143/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-tool-stage-grouping-live-transition.test.ts`；冲突已含我方改动，解完写入新路径      |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-running-send-now.json`                         | +11/-22  | +102/-5   | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-tool-groups-history-restore.test.ts`                             | —        | +139/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-tool-groups-history-restore.test.ts`；冲突已含我方改动，解完写入新路径              |
| `packages/desktop/test/e2e/conversation-session/conversation-session-running-queue.test.ts`                                           | —        | +136/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-running-queue.test.ts`；冲突已含我方改动，解完写入新路径                            |
| `packages/desktop/test/e2e/conversation-session/conversation-session-tool-group-reasoning-visibility-boundary.test.ts`                | —        | +135/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-tool-group-reasoning-visibility-boundary.test.ts`；冲突已含我方改动，解完写入新路径 |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-subagent-model-boundary.json`                     | +56/-8   | +63/-8    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/jwt-expiry-reauthentication.test.ts`                                                                       | —        | +132/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/manual-review/pending/jwt-expiry-reauthentication.test.ts`；冲突已含我方改动，解完写入新路径                                                        |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-tool-stage-grouping-live-transition.json`         | +49/-7   | +56/-7    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-changes-group-responsive-file-summary.json`       | +47/-7   | +54/-7    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/electron-builder.config.js`                                                                                         | +24/-2   | +64/-18   | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-file-tools-atomic-write.test.ts`                                 | —        | +105/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-file-tools-atomic-write.test.ts`；冲突已含我方改动，解完写入新路径                  |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-tool-groups-history-restore.json`                 | +33/-5   | +61/-5    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plugin-builtin-workspace-disable.test.ts`                        | —        | +100/-0   | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plugin-builtin-workspace-disable.test.ts`；冲突已含我方改动，解完写入新路径         |
| `packages/desktop/test/e2e/conversation-session/conversation-session-v4-rewind-queue-background.test.ts`                              | +10/-36  | +18/-36   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-tool-group-reasoning-visibility-boundary.json`    | +40/-6   | +47/-6    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-compact-interrupted.test.ts`                                     | —        | +93/-0    | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-compact-interrupted.test.ts`；冲突已含我方改动，解完写入新路径                      |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-ssh-remote-task-lifecycle.json`                   | +40/-5   | +40/-5    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/helpers/conversation-session-tool-groups.ts`                                                               | +10/-22  | +24/-31   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-ssh-remote-cold-reconnect.json`                | +34/-6   | +38/-6    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-ssh-remote-server-fault.json`                  | +34/-6   | +38/-6    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-ssh-remote-banner-reconnect.json`              | +33/-6   | +37/-6    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-remote-dialog-closes-workspace-menu.test.ts`                     | —        | +77/-0    | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-remote-dialog-closes-workspace-menu.test.ts`；冲突已含我方改动，解完写入新路径      |
| `packages/desktop/vite.config.ts`                                                                                                     | +49/-2   | +24/-2    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-tool-actions.test.ts`                                            | —        | +65/-0    | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-tool-actions.test.ts`；冲突已含我方改动，解完写入新路径                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plugin-mcp-skill-workspace-disabled.test.ts`                     | —        | +62/-0    | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plugin-mcp-skill-workspace-disabled.test.ts`；冲突已含我方改动，解完写入新路径      |
| `packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts`                                                                 | +12/-1   | +35/-5    | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/plugin-management/plugin-runtime-env-agent-projection.json`                              | +2/-8    | +32/-10   | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plugin-mcp-skill-workspace-isolation.test.ts`                    | —        | +46/-0    | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plugin-mcp-skill-workspace-isolation.test.ts`；冲突已含我方改动，解完写入新路径     |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-plugin-mcp-skill-workspace-root.json`          | +4/-1    | +20/-19   | theirs 为底 + 回放我方  |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/cases/conversation-session/conversation-session-subagent-team-scope.json`                         | +14/-2   | +21/-2    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-modified-submit-delivery.json`                 | +3/-11   | +14/-11   | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-send-message-resume-stop.json`                 | +4/-16   | +6/-7     | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-plugin-mcp-skill-workspace-root.test.ts`                         | —        | +32/-0    | 三方逐段（base=旧路径） | 上游重命名自 `packages/desktop/test/e2e/conversation-session/manual-review/pending/conversation-session-plugin-mcp-skill-workspace-root.test.ts`；冲突已含我方改动，解完写入新路径          |
| `packages/desktop/src/main/webRemoteControlSharedHostAttachments.ts`                                                                  | +5/-3    | +19/-2    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/conversation-session/conversation-session-send-message-resume-stop.test.ts`                                | +2/-6    | +11/-4    | 三方逐段                |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-unregistered-tool-cold-snapshot.json`          | +4/-14   | +2/-2     | ours 为底               |                                                                                                                                                                                             |
| `packages/desktop/test/e2e/helpers/workspace-agent-warmup.ts`                                                                         | +1/-1    | +5/-1     | theirs 为底 + 回放我方  |                                                                                                                                                                                             |

## B8 server（3）

| 文件                                                              | ours     | theirs   | 处理基线 | 备注 |
| ----------------------------------------------------------------- | -------- | -------- | -------- | ---- |
| `packages/zcode-server-cli/src/runtime/lock.ts`                   | +149/-43 | +152/-44 | 三方逐段 |      |
| `packages/server/src/source-server/transportAdapter.ts`           | +95/-16  | +73/-31  | 三方逐段 |      |
| `packages/zcode-server-cli/src/packaging/stageRemoteAssetsCli.ts` | +8/-21   | +10/-1   | 三方逐段 |      |

## B9 ui/web（25）

| 文件                                                     | ours     | theirs    | 处理基线               | 备注 |
| -------------------------------------------------------- | -------- | --------- | ---------------------- | ---- |
| `packages/ui/src/i18n/locales/en-US.ts`                  | +624/-7  | +452/-110 | 三方逐段               |      |
| `packages/ui/src/i18n/locales/zh-CN.ts`                  | +593/-7  | +417/-108 | 三方逐段               |      |
| `packages/ui/src/v4/SessionPane.tsx`                     | +212/-66 | +373/-225 | 三方逐段               |      |
| `packages/ui/src/v4/ConversationComposer.tsx`            | +229/-61 | +282/-86  | 三方逐段               |      |
| `packages/ui/src/store/mcpStore.ts`                      | +182/-67 | +242/-123 | 三方逐段               |      |
| `packages/ui/src/v4/ConversationTimeline.tsx`            | +164/-42 | +213/-95  | 三方逐段               |      |
| `packages/ui/src/v4/useConversationTimelineFind.ts`      | +41/-57  | +223/-76  | theirs 为底 + 回放我方 |      |
| `packages/ui/src/v4/ConversationTurnNavigator.tsx`       | +14/-38  | +162/-124 | theirs 为底 + 回放我方 |      |
| `packages/ui/src/v4/conversationTurnNavigatorHelpers.ts` | +8/-21   | +233/-65  | theirs 为底 + 回放我方 |      |
| `packages/ui/src/settings/SubagentsSection.tsx`          | +47/-6   | +133/-103 | theirs 为底 + 回放我方 |      |
| `packages/ui/src/SettingsPage.tsx`                       | +118/-14 | +80/-69   | 三方逐段               |      |
| `packages/ui/src/settings/AutomationEditView.tsx`        | +245/-15 | +12/-6    | ours 为底              |      |
| `packages/ui/src/app-shell/AnimatedSidePanePanel.tsx`    | +132/-2  | +32/-1    | ours 为底              |      |
| `packages/ui/src/project-sidebar/remote-navigation.ts`   | +38/-11  | +76/-11   | 三方逐段               |      |
| `packages/ui/src/Root.tsx`                               | +47/-38  | +29/-15   | 三方逐段               |      |
| `packages/ui/src/v4/conversationFindIndex.ts`            | +13/-20  | +65/-30   | 三方逐段               |      |
| `packages/ui/src/onboarding/OnboardingDialog.tsx`        | +10/-0   | +45/-61   | theirs 为底 + 回放我方 |      |
| `packages/ui/src/v4/composer/composerPromptContexts.ts`  | +49/-16  | +4/-14    | ours 为底              |      |
| `packages/ui/src/v4/conversationFindHighlightDom.ts`     | +4/-14   | +28/-19   | 三方逐段               |      |
| `packages/ui/src/settings/settingsPageConfig.ts`         | +24/-6   | +30/-1    | 三方逐段               |      |
| `packages/ui/src/prompt-editor/ChatPromptEditor.tsx`     | +6/-1    | +12/-2    | 三方逐段               |      |
| `packages/ui/src/project-sidebar/CONTRACT.md`            | +7/-3    | +5/-1     | 三方逐段               |      |
| `packages/ui/src/lib/chatPlaceholder.ts`                 | +1/-3    | +3/-7     | 三方逐段               |      |
| `packages/ui/src/v4/V4ChatPane.tsx`                      | +2/-1    | +3/-0     | 三方逐段               |      |
| `packages/ui/src/v4/WorkbenchPane.tsx`                   | +1/-1    | +2/-0     | 三方逐段               |      |

## B10 docs（38）

| 文件                                                                                 | ours      | theirs      | 处理基线                | 备注                                                                                                      |
| ------------------------------------------------------------------------------------ | --------- | ----------- | ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `docs/testing/conversation-session-e2e-coverage-matrix.md`                           | +33/-33   | +2782/-1057 | theirs 为底 + 回放我方  |                                                                                                           |
| `docs/conversation-session-case-catalog.md`                                          | +18/-18   | +1193/-418  | theirs 为底 + 回放我方  |                                                                                                           |
| `docs/dynamic-workflow/launch.md`                                                    | +372/-336 | +21/-9      | ours 为底               |                                                                                                           |
| `docs/conversation-product-protocol.md`                                              | +273/-273 | +3/-3       | ours 为底               |                                                                                                           |
| `docs/model-provider-regression-case-catalog.md`                                     | +132/-133 | +144/-132   | 三方逐段                |                                                                                                           |
| `docs/testing/conversation-session-background-e2e-coverage-matrix.md`                | +101/-101 | +105/-101   | 三方逐段                |                                                                                                           |
| `docs/dynamic-workflow/concurrency.md`                                               | +160/-147 | +63/-4      | ours 为底               |                                                                                                           |
| `docs/dynamic-workflow/authoring.md`                                                 | +160/-121 | +66/-12     | ours 为底               |                                                                                                           |
| `docs/testing/browser-use-coverage-matrix.md`                                        | —         | +339/-0     | 三方逐段（base=旧路径） | 上游重命名自 `docs/testing/browser-use-codex-parity-coverage-matrix.md`；冲突已含我方改动，解完写入新路径 |
| `docs/testing/conversation-session-fault-e2e-coverage-matrix.md`                     | +83/-83   | +83/-83     | 三方逐段                |                                                                                                           |
| `docs/superpowers/plans/2026-07-07-exit-plan-mode-plan-file-compact-continuity.md`   | +164/-130 | +10/-10     | ours 为底               |                                                                                                           |
| `docs/testing/conversation-session-decision-workflow-board.md`                       | +137/-137 | +5/-7       | ours 为底               |                                                                                                           |
| `docs/dynamic-workflow/transcript-and-notifications.md`                              | +113/-108 | +1/-1       | ours 为底               |                                                                                                           |
| `docs/testing/conversation-session-goal-specific-coverage-matrix.md`                 | +59/-59   | +47/-43     | 三方逐段                |                                                                                                           |
| `docs/browser-use/2026-07-31-browser-generic-target-popup-recovery-guidance-spec.md` | +94/-94   | +1/-1       | ours 为底               |                                                                                                           |
| `docs/superpowers/plans/2026-07-23-browser-background-screenshot-surface.md`         | +77/-80   | +6/-6       | ours 为底               |                                                                                                           |
| `docs/off-peak-task/tech-design.md`                                                  | +43/-43   | +34/-25     | 三方逐段                |                                                                                                           |
| `docs/conversation-protocol-declaration.md`                                          | +59/-59   | +14/-12     | ours 为底               |                                                                                                           |
| `docs/testing/conversation-session-decision-e2e-roadmap.md`                          | +4/-4     | +67/-69     | theirs 为底 + 回放我方  |                                                                                                           |
| `docs/testing/conversation-session-fork-cross-product-matrix.md`                     | +32/-32   | +40/-32     | 三方逐段                |                                                                                                           |
| `docs/browser-use/2026-07-14-browser-resize-operation-warning-spec.md`               | +61/-61   | +1/-1       | ours 为底               |                                                                                                           |
| `docs/monitoring/business-monitoring.md`                                             | +34/-34   | +34/-1      | 三方逐段                |                                                                                                           |
| `docs/conversation-product-state-space.md`                                           | +43/-43   | +3/-3       | ours 为底               |                                                                                                           |
| `docs/monitoring/conversation-telemetry-v4.md`                                       | +17/-12   | +55/-5      | 三方逐段                |                                                                                                           |
| `docs/architecture/r3-source-server-remote-open-issues.md`                           | +28/-29   | +31/-0      | 三方逐段                |                                                                                                           |
| `docs/specs/workspace-hook-trust-persistent-only.md`                                 | +35/-35   | +6/-6       | ours 为底               |                                                                                                           |
| `docs/testing/conversation-session-tool-cross-product-matrix.md`                     | +36/-36   | +5/-5       | ours 为底               |                                                                                                           |
| `docs/testing/subagents-built-in-model-overrides-e2e-coverage-matrix.md`             | +2/-2     | +34/-30     | theirs 为底 + 回放我方  |                                                                                                           |
| `docs/plugin-creator.md`                                                             | +11/-11   | +28/-12     | 三方逐段                |                                                                                                           |
| `docs/settings-command-list.md`                                                      | +18/-18   | +3/-0       | ours 为底               |                                                                                                           |
| `docs/ssh-remote-app-global-state-authority.md`                                      | +9/-9     | +9/-9       | 三方逐段                |                                                                                                           |
| `docs/superpowers/specs/2026-07-03-remote-mcp-sync-design.md`                        | +12/-2    | +15/-5      | 三方逐段                |                                                                                                           |
| `docs/superpowers/plans/2026-07-29-selection-side-chat-multi-open.md`                | +11/-0    | +12/-1      | 三方逐段                |                                                                                                           |
| `docs/runtime-tools/embedded-search-native-build.md`                                 | +4/-4     | +6/-4       | 三方逐段                |                                                                                                           |
| `docs/start-plan-provider-business-errors.md`                                        | +7/-7     | +1/-1       | ours 为底               |                                                                                                           |
| `docs/testing/file-tools-atomic-write-e2e-coverage-matrix.md`                        | +5/-5     | +1/-1       | ours 为底               |                                                                                                           |
| `docs/superpowers/plans/2026-07-23-browser-guest-crash-recovery.md`                  | +9/-0     | +1/-1       | ours 为底               |                                                                                                           |
| `docs/superpowers/plans/2026-07-02-agent-step-message-scope-e2e.md`                  | +4/-0     | +1/-1       | 三方逐段                |                                                                                                           |
