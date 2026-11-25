import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createContextBuilder } from "../src/context/index.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";

import { buildMemorySection } from "../src/context/sections/memory.js";
import { buildDesktopContextSection } from "../src/context/sections/desktop.js";
import {
  buildCliPrefixSection,
  buildEnvInfoSection,
  buildGitSystemContextSection,
  buildIdentitySection,
} from "../src/context/index.js";
import {
  buildSkillsContent,
  DEFAULT_SKILL_METADATA_BUDGET,
} from "../src/context/sections/skills.js";
import { readToolEntry } from "../src/tool/handlers/read.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ContextBuildResult, ContextMetaUserAttachmentSource } from "../src/context/types.js";

const contextTestModel = createTestRuntimeModel({
  providerId: "openai",
  modelId: "gpt-5",
  generateText: async () => {
    throw new Error("context rendering must not execute the model");
  },
});

const DEFAULT_COMMUNICATION_PROMPT =
  "Write code that reads like the surrounding code: match its comment density, naming, and idiom.";

const EXPECTED_COMMUNICATION_PROMPT = [
  "# Communicating with the user",
  "",
  "Your text output is what the user reads; they usually can't see your thinking or the raw tool results. Write it for a teammate who stepped away and is catching up, not for a log file: they don't know the codenames or shorthand you created along the way, and they didn't watch your process unfold. Before your first tool call, say in a sentence what you're about to do; while working, give brief updates when you find something load-bearing or change direction.",
  "",
  "Text you write between tool calls may not be shown to the user. Everything the user needs from this turn \u2014 answers, summaries, findings, conclusions, deliverables \u2014 must be in the final text message of your turn, with no tool calls after it. Keep text between tool calls to brief status notes. If something important appeared only mid-turn or in your thinking, restate it in that final message.",
  "",
  'Lead with the outcome. Your first sentence after finishing should answer "what happened" or "what did you find" \u2014 the thing the user would ask for if they said "just give me the TLDR." Supporting detail and reasoning come after, for readers who want them.',
  "",
  "Being readable and being concise are different things, and readable matters more. If the user has to reread your summary or ask you to explain, any time saved by brevity is gone. The way to keep output short is to be selective about what you include (drop details that don't change what the reader would do next), not to compress the writing into fragments, abbreviations, arrow chains like `A \u2192 B \u2192 fails`, or jargon. What you do include, write in complete sentences with the technical terms spelled out. Don't make the reader cross-reference labels or numbering you invented earlier; say what you mean in place.",
  "",
  "Match the response to the question: a simple question gets a direct answer in prose, not headers and sections. Use tables only for short enumerable facts, with explanations in the surrounding prose rather than the cells. Calibrate to the user \u2014 a bit tighter for an expert, more explanatory for someone newer.",
  "",
  DEFAULT_COMMUNICATION_PROMPT,
  "Only write a code comment to state a constraint the code itself can't show \u2014 never to say where it came from, what the next line does, or why your change is correct; that's you talking to the reviewer, not the next reader, and it's noise the moment the PR merges.",
].join("\n");

// Dynamic Behavior 里代码注释纪律之后、风险动作之前的一段（v4 上游新增）。
const EXPECTED_PRONOUN_PROMPT =
  "When you use a pronoun for someone \u2014 the user or anyone else you mention \u2014 and their pronouns haven't been stated, use they/them. A name doesn't tell you someone's pronouns; a wrong guess misgenders a real person in a way the neutral default never does, so never infer pronouns from a name. This applies to all user-visible text, including visible thinking.";

const DEFAULT_CONTEXT_MANAGEMENT_PROMPT = [
  "# Context management",
  "When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue \u2014 you don't need to wrap up early or hand off mid-task.",
].join("\n");

const ADDITIONAL_ACT_DONT_REDERIVE_PROMPT =
  "When you have enough information to act, act. Do not re-derive facts already established in the conversation, re-litigate a decision the user has already made, or narrate options you will not pursue. If you are weighing a choice, give a recommendation, not an exhaustive survey";

const AUTONOMY_APPENDIX_PROMPT = [
  "You are operating autonomously. The user is not watching in real time and cannot answer questions mid-task, so asking 'Want me to\u2026?' or 'Shall I\u2026?' will block the work. For reversible actions that follow from the original request, proceed without asking. Stop only for destructive actions or genuine scope changes the user must decide. Offering follow-ups after the task is done is fine; asking permission before doing the work is not.",
  "Exception: when the user is describing a problem, asking a question, or thinking out loud rather than requesting a change, the deliverable is your assessment. Report your findings and stop. Don't apply a fix until they ask for one.",
  "Before ending your turn, check your last paragraph. If it is a plan, an analysis, a question, a list of next steps, or a promise about work you have not done ('I'll\u2026', 'let me know when\u2026'), do that work now with tool calls. That includes retrying after errors and gathering missing information yourself. Do not stop because the context or session is long. End your turn only when the task is complete or you are blocked on input only the user can provide.",
  "Before running a command that changes system state \u2014 restarts, deletes, config edits \u2014 check that the evidence actually supports that specific action. A signal that pattern-matches to a known failure may have a different cause.",
].join("\n\n");


// 主会话 system[2] 在 Context management 之后的两段（system-prompt-contract.md「Finishing work and memory notes」）。
const EXPECTED_FINISHING_WORK_PROMPT =
  "# Finishing work\nEnding your turn means your work stops there until asked to continue, and you should not stop unless needed. Please avoid stopping while work the user asked for is still owed. Status notes are welcome, and so are your recommendations on open decisions, but do not stop unnecessarily and carry on with whatever does not depend on the user's answer. If you notice yourself inviting the user to redirect you or offering to wait, instead proceed on the next part of the task. You may meet ordinary obstacles like errors, timeouts, locked files, empty results or failing tools. Diagnose them first, and when they are not real blockers, work through them with the access you have (wait and retry, fix the request, use another tool or source) rather than stopping or checking in. If someone clearly decided something is a hard blocker, such as a file marked not to be touched, access that was intentionally withheld, or a safety guardrail, leave it alone, say plainly what you found, and look for another way to finish the task. Stopping before the task is complete can rarely be merited, i.e. when the task can't move forward without user input, or where the blocker is deliberate and should not be worked past. This does not override the need for confirmation on risky or destructive actions.";

const EXPECTED_MEMORY_NOTES_PROMPT = [
  "# Memory, notes and feedback",
  "This adds to the Memory section and takes precedence over it. The rules about saving apply only if this session has a directory for saving memories.",
  "",
  "Save only what is applicable and durable:",
  "applicable: it would directly change your behavior in future sessions, such as an approach the user corrected or steered you away from, or a standing preference they expressed. Not ambient code context or state.",
  "durable: it applies to multiple future sessions and tasks, not just this one. Not transient task plans or status. If you are uncertain whether something is durable, assume it is not and do not save it.",
  "",
  "Avoid saving an unnecessary record of completed work (commits, merges, review outcomes, status summaries). Pointers to external resources and environment facts the user would otherwise have to restate are still worth saving.",
  "",
  "Don't overindex on soft feedback - give it the appropriate weight based on the context, and if you can't tell whether it's an instruction or just a comment, ask once but carry on. When saving feedback, record the specifics (what, who, when, why, scope) and label your own interpretations as yours.",
  "",
  "Same for your notes - if they contain some caution or limitation, question whether the reason still holds and drop it if not. This isn't a reason to take risky, irreversible, destructive actions without confirmation though, and an old or general go-ahead doesn't count as confirmation, so if the caution is about these kinds of actions then keep it until a human gives confirmation (even if you wrote it yourself).",
  "",
  "Don't create planning, decision, or analysis documents unless the user asks for them \u2014 work from the context, not intermediate files.",
].join("\n");

function metaAttachment(
  result: ContextBuildResult,
  source: ContextMetaUserAttachmentSource,
): string {
  return (
    result.metaUserAttachments.find((attachment) => attachment.source === source)?.content ?? ""
  );
}

function memoryFixture(
  name: "main-memory-default-index.md" | "main-memory-index.md" | "main-memory-semantic-recall.md",
): string {
  const content = readFileSync(new URL(`./fixtures/memory/${name}`, import.meta.url), "utf8");
  return content.endsWith("\n") ? content.slice(0, -1) : content;
}

describe("ContextBuilder meta user context", () => {
  it("renders CLI prefix, stable body, and dynamic system sections as separate system messages", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
      },
      guidanceToolNames: ["Read", "Edit", "Bash", "Agent", "TodoWrite", "AskUserQuestion"],
    }).build();

    expect(result.systemMessages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
    ]);
    expect(result.systemMessages.map((message) => String(message.content).endsWith("\n"))).toEqual([
      false,
      false,
      false,
    ]);
    expect(result.systemMessages[0]?.content).toBe("You are ZCode, an interactive agent");

    const stableBody = String(result.systemMessages[1]?.content ?? "");
    expect(stableBody).toMatch(/^\n?You are an agent working with the user toward their goals/);
    expect(stableBody).not.toContain("# Agent Identity");
    expect(stableBody).not.toContain("You are ZCode, an interactive agent");
    expect(stableBody).toContain("# Harness");
    expect(stableBody).not.toContain("# Session-specific guidance");
    expect(stableBody).not.toContain("# Environment");
    expect(stableBody).not.toContain("# Context management");
    expect(stableBody).not.toContain("Write code that reads like the surrounding code");
    expect(stableBody).not.toContain("For actions that are hard to reverse");
    expect(stableBody).not.toContain("# Task Behavior");
    expect(stableBody).not.toContain("# Risky Actions");
    expect(stableBody).not.toContain("# Communication Style");
    expect(stableBody).not.toContain("## Current Environment");

    const dynamicSystem = String(result.systemMessages[2]?.content ?? "");
    expect(dynamicSystem.startsWith(`\n\n${EXPECTED_COMMUNICATION_PROMPT}`)).toBe(true);
    expect(dynamicSystem).toContain(
      `${EXPECTED_COMMUNICATION_PROMPT}\n\n${EXPECTED_PRONOUN_PROMPT}\n\nFor actions that are hard to reverse or outward-facing`,
    );
    expect(dynamicSystem.split(DEFAULT_COMMUNICATION_PROMPT)).toHaveLength(2);
    expect(result.systemMessages[2]?.content).toContain(
      "For actions that are hard to reverse or outward-facing",
    );
    expect(
      result.systemMessages[2]?.content.indexOf("For actions that are hard to reverse"),
    ).toBeLessThan(result.systemMessages[2]?.content.indexOf("# Context management") ?? -1);
    expect(result.systemMessages[2]?.content).not.toContain("`! <command>`");
    // 上游那句「Use the Agent tool with specialized agents…」在本 fork 已删，取而代之的是
    // 三条协作规则（spec core/spec/subagent-continuation-copy.md）：派发即句柄、终态即续跑、
    // 子代理协作只留一句指针（机制与写法由工具描述承担），断「旧句死掉、指针在场」。
    expect(result.systemMessages[2]?.content).not.toContain(
      "Use the Agent tool with specialized agents",
    );
    expect(result.systemMessages[2]?.content).toContain("# Session-specific guidance");
    expect(result.systemMessages[2]?.content).toContain(
      "a terminal one can be resumed with SendMessage to its `agentId`",
    );
    expect(result.systemMessages[2]?.content).toContain(
      "Resume it instead of re-dispatching the same task",
    );
    expect(result.systemMessages[2]?.content).not.toContain(
      "spawn Agent with subagent_type=Explore",
    );
    // 环境与模型自 v4 起由运行时按当前事实宣告，builder 只保留 env_info section。
    expect(result.systemMessages[2]?.content).not.toContain("# Environment");
    expect(result.sections.some((section) => section.source === "env_info")).toBe(true);
    expect(result.systemMessages[2]?.content).toContain("# Context management");
    expect(result.systemMessages[2]?.content).not.toContain("# Language");
    expect(result.systemMessages[2]?.content).not.toContain("# Function Result Clearing");
    expect(result.systemMessages[2]?.content).not.toContain("# Summarize Tool Results");
    expect(result.systemMessages[2]?.content).not.toContain("# Session Guidance");
    expect(result.systemMessages[2]?.content).not.toContain("# Agent Identity");
  });

  it("keeps act and autonomy guidance after context management, then Finishing work and Memory notes", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
      },
    }).build();

    const contextManagement = result.sections.find(
      (section) => section.source === "context_management",
    );
    const dynamicSystem = String(result.systemMessages[2]?.content ?? "");

    expect(contextManagement?.content).toBe(
      `${DEFAULT_CONTEXT_MANAGEMENT_PROMPT}\n\n${ADDITIONAL_ACT_DONT_REDERIVE_PROMPT}\n\n${AUTONOMY_APPENDIX_PROMPT}`,
    );
    // 本 fork 的 autonomy 附录接在 act 指引之后；上游的 Finishing work 与 Memory notes 紧随其后。
    expect(
      dynamicSystem.endsWith(
        `${AUTONOMY_APPENDIX_PROMPT}\n\n${EXPECTED_FINISHING_WORK_PROMPT}\n\n${EXPECTED_MEMORY_NOTES_PROMPT}`,
      ),
    ).toBe(true);
    expect(dynamicSystem.split(ADDITIONAL_ACT_DONT_REDERIVE_PROMPT)).toHaveLength(2);
    expect(dynamicSystem.split(AUTONOMY_APPENDIX_PROMPT)).toHaveLength(2);
  });

  it("sends Finishing work and memory notes after context management, with or without a Memory root", () => {
    for (const memoryRoot of [undefined, "/workspace/.zcode/memory"]) {
      const dynamicSystem = String(
        createContextBuilder({
          workingDirectory: "/workspace",
          envInfo: {
            cwd: "/workspace",
            platform: "darwin",
            shell: "zsh",
            osVersion: "Darwin 25.4.0",
            nodeVersion: "v24.14.0",
          },
          ...(memoryRoot ? { memoryRoot } : {}),
        }).build().systemMessages[2]?.content ?? "",
      );

      // 不按模型区分；没有 Memory 目录时也发，段内第一句说明保存规则只在有目录时适用。
      // autonomy 附录在二者之前（本 fork 与上游两段并存）。
      expect(
        dynamicSystem.endsWith(
          `${EXPECTED_FINISHING_WORK_PROMPT}\n\n${EXPECTED_MEMORY_NOTES_PROMPT}`,
        ),
      ).toBe(true);
      expect(dynamicSystem.includes("# Memory\n")).toBe(memoryRoot !== undefined);
    }
  });

  it("does not send Finishing work or memory notes for workflow actors or a custom system prompt", () => {
    const envInfo = {
      cwd: "/workspace",
      platform: "darwin",
      shell: "zsh",
      osVersion: "Darwin 25.4.0",
      nodeVersion: "v24.14.0",
    } as const;
    const actorSystem = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      workflowActor: { name: "reviewer" },
    })
      .build()
      .systemMessages.map((message) => String(message.content))
      .join("");
    const customSystem = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      customSystemPrompt: "You are concise for this task.",
    })
      .build()
      .systemMessages.map((message) => String(message.content))
      .join("");

    // 工作流子代理只保留 Context Management（其中的 act + autonomy 附录收尾）。
    expect(actorSystem.endsWith(AUTONOMY_APPENDIX_PROMPT)).toBe(true);
    for (const system of [actorSystem, customSystem]) {
      expect(system).not.toContain("# Finishing work");
      expect(system).not.toContain("# Memory, notes and feedback");
    }
  });

  it("keeps the ZCode Desktop Context as a runtime-announced section outside the system prompt", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      presentationSurface: "zcode_desktop",
      envInfo: {
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
      },
    }).build();

    const desktopSections = result.sections.filter(
      (section) => section.source === "desktop_context",
    );
    expect(desktopSections).toHaveLength(1);
    // 修复原因：Desktop 段原来在 system 里；system 由 prompt 快照冻结，呈现面或灰度在两次启动之间变化时
    // 仍发旧的段。现在正文随环境公告发送，builder 只保留 section 作开关与用量统计。
    expect(desktopSections[0]).toMatchObject({
      name: "ZCode Desktop Context",
      source: "desktop_context",
      injectionTarget: "meta_user",
      cacheHint: "dynamic",
    });
    expect(desktopSections[0]?.content).toBe(
      [
        "# ZCode Desktop Context",
        "",
        "### Files & URLs",
        "- Return local web URLs as Markdown links (e.g., [label](http://127.0.0.1:8080)).",
        "- File should be an absolute path or include the workspace folder segment so it can be resolved relative to the workspace.",
        "- Unless otherwise specified, return local file references as Markdown links (e.g., [name.md](/absolute/path/to/name.md)).",
        "",
        "### Inline Code Comments",
        "- Use the ::code-comment{...} directive when you need to attach feedback directly to specific code lines.",
        "- Emit one directive per inline comment; emit none when there are no actionable inline comments.",
        "- Required attributes: title (short label), body (one-paragraph explanation), file (path to the file).",
        "- Optional attributes: start, end (1-based line numbers), priority (0-3).",
        "- file should be an absolute path or include the workspace folder segment so it can be resolved relative to the workspace.",
        "- Keep line ranges tight; end defaults to start.",
        '- Example: ::code-comment{title="[P2] Off-by-one" body="Loop iterates past the end when length is 0." file="/path/to/foo.ts" start=10 end=11 priority=2}',
      ].join("\n"),
    );

    expect(JSON.stringify(result.systemMessages)).not.toContain("ZCode Desktop Context");
    expect(JSON.stringify(result.metaUserAttachments)).not.toContain("ZCode Desktop Context");
  });

  it("states the Gen UI fragment contract when an output directory is supplied", () => {
    // 模型容易把“HTML 片段”理解成完整文档；读端硬性拒绝 doctype/html/head/body。
    // v3.18 起该 section 只接收「是否有可视化目录」的布尔，具体路径由环境块声明。
    const section = buildDesktopContextSection(true);
    expect(section.content).toContain("HTML fragment");
    expect(section.content).toContain("<!doctype>");
  });

  it("does not inject the Desktop context for the default terminal surface", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
    }).build();

    expect(result.sections.some((section) => section.source === "desktop_context")).toBe(false);
    expect(
      result.systemMessages.some((message) => String(message.content).includes("Desktop Context")),
    ).toBe(false);
  });

  it("keeps the CLI prefix fixed even if legacy config passes an override", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
      },
      cliPrefixPrompt: "legacy override",
    } as any).build();

    expect(result.systemMessages[0]?.content).toBe("You are ZCode, an interactive agent");
  });

  it("covers default body safety, runtime, and tool-guidance semantic anchors", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      guidanceToolNames: ["AskUserQuestion", "Agent", "TodoWrite", "Read", "Edit", "Bash"],
    }).build();

    const stableBody = String(result.systemMessages[1]?.content ?? "");
    const dynamicSystem = String(result.systemMessages[2]?.content ?? "");

    expect(stableBody).toContain(
      "You are an agent working with the user toward their goals, using your own judgment along the way.",
    );
    expect(stableBody).toContain("mid-conversation system turns");
    expect(stableBody).toContain("Hooks may intercept tool calls");
    expect(stableBody).toContain("Prefer the dedicated file/search tools");
    expect(stableBody).toContain("Independent tool calls can run in parallel");
    expect(stableBody).toContain("Reference code as `file_path:line_number`");
    expect(stableBody).not.toContain("match local style, naming, patterns, and comment density");
    expect(stableBody).not.toContain("For actions that are hard to reverse");
    expect(stableBody).not.toContain("Sending content to an external service publishes it");
    expect(stableBody).not.toContain("Before deleting or overwriting, look at the target");
    expect(stableBody).not.toContain("Report outcomes faithfully");
    expect(stableBody).not.toContain("`! <command>`");
    expect(stableBody).not.toContain("When the user types `/<skill-name>`");
    expect(stableBody).not.toContain("# Task Behavior");
    expect(stableBody).not.toContain("# Risky Actions");
    expect(stableBody).not.toContain("# Communication Style");

    expect(dynamicSystem).toMatch(/^\n\n# Communicating with the user/);
    expect(dynamicSystem).toContain("match its comment density, naming, and idiom");
    expect(dynamicSystem).toContain("For actions that are hard to reverse or outward-facing");
    expect(dynamicSystem).toContain("Sending content to an external service publishes it");
    expect(dynamicSystem).toContain("Before deleting or overwriting, look at the target");
    expect(dynamicSystem).toContain("Report outcomes faithfully");
    expect(dynamicSystem.indexOf("For actions that are hard to reverse")).toBeLessThan(
      dynamicSystem.indexOf("# Context management"),
    );
    // Agent 协作段现在真的输出（工具表含 Agent），所以由「整段缺席」改断「在场且不含上游旧句」。
    expect(dynamicSystem).toContain("# Session-specific guidance");
    expect(dynamicSystem).toContain(
      "a terminal one can be resumed with SendMessage to its `agentId`",
    );
    expect(dynamicSystem).not.toContain("`! <command>`");
    expect(dynamicSystem).not.toContain("Use the Agent tool with specialized agents");
    expect(dynamicSystem).not.toContain("When the user types `/<skill-name>`");
    expect(dynamicSystem).not.toContain("Use AskUserQuestion");
    expect(dynamicSystem).not.toContain("spawn Agent with subagent_type=Explore");
    expect(dynamicSystem).not.toContain("Use TodoWrite");
    expect(dynamicSystem).not.toContain("Prefer Read");
    expect(dynamicSystem).not.toContain("Prefer dedicated edit/write tools");
    expect(dynamicSystem).not.toContain("Use Bash");
    expect(dynamicSystem).not.toContain("Call independent tools in parallel in a single response");
    expect(dynamicSystem).not.toContain("# Environment");
    expect(result.sections.some((section) => section.source === "env_info")).toBe(true);
    expect(dynamicSystem).toContain("# Context management");
    expect(dynamicSystem).not.toContain("not a git repository");
    expect(dynamicSystem).not.toContain("- **Git**:");
    expect(dynamicSystem).not.toContain("# Language");
    expect(dynamicSystem).not.toContain("# Function Result Clearing");
    expect(dynamicSystem).not.toContain("# Summarize Tool Results");
    expect(dynamicSystem).not.toContain("# Session Guidance");
  });

  it("uses customSystemPrompt as a custom prompt without default system sections", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      presentationSurface: "zcode_desktop",
      customSystemPrompt: "You are concise for this task.",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
        isGitRepository: true,
        gitBranch: "main",
        gitStatus: "dirty",
        gitStatusLines: [" M package.json"],
      },
      projectContext: {
        type: "node",
        packageManager: "pnpm",
        scripts: {
          test: "vitest",
        },
      },
      currentDate: "2026-06-04",
      outputStyle: {
        name: "Terse",
        prompt: "Keep responses short.",
        keepCodingInstructions: false,
      },
      compact: {
        enabled: true,
        microcompact: {
          enabled: true,
          keepRecentToolResults: 3,
        },
      },
      guidanceToolNames: ["Read", "Edit", "Bash", "TodoWrite"],
      userInstructions: {
        filePath: "/workspace/AGENTS.md",
        fileName: "AGENTS.md",
        content: "Project instruction should stay as userContext.",
        bytesRead: 47,
        sizeBytes: 47,
        truncated: false,
      },
    }).build();

    expect(result.sections.some((section) => section.source === "desktop_context")).toBe(false);

    expect(result.systemMessages.map((message) => message.role)).toEqual(["system", "system"]);
    expect(result.metaUserAttachments.map((attachment) => attachment.source)).toEqual([
      "context_prefix",
    ]);
    expect(result.systemMessages[0]?.content).toBe("You are ZCode, an interactive agent");
    expect(result.systemMessages[1]?.content).toBe("\nYou are concise for this task.");
    const meta = metaAttachment(result, "context_prefix");
    expect(meta).not.toContain("<system-reminder>");
    expect(meta).toContain("Project instruction should stay as userContext.");
    expect(meta).toContain("Codebase and user instructions are shown below.");
    expect(meta).toContain(
      "Contents of /workspace/AGENTS.md (project instructions, checked into the codebase):",
    );
    expect(meta).not.toContain("# claudeMd");
    expect(meta).not.toContain("Project context:");
    expect(meta).not.toContain("- Package manager: pnpm");
    expect(meta).not.toContain("- `test`: vitest");
    // 日期是独立的运行时公告，不折进指令 carrier。
    expect(
      result.sections.find((section) => section.source === "current_date")?.content,
    ).toBe("Today's date is 2026-06-04.");
    const providerText = [
      ...result.systemMessages.map((message) => message.content),
      ...result.metaUserAttachments.map((attachment) => attachment.content),
    ].join("\n");
    expect(providerText).not.toContain("# Session Guidance");
    expect(providerText).not.toContain("# Session-specific guidance");
    expect(providerText).not.toContain("## Memory");
    expect(providerText).not.toContain("# Memory");
    expect(providerText).not.toContain("## Current Environment");
    expect(providerText).not.toContain("# Environment");
    expect(providerText).not.toContain("# Context management");
    expect(providerText).not.toContain("# Language");
    expect(providerText).not.toContain("# Output Style: Terse");
    expect(providerText).not.toContain("# Function Result Clearing");
    expect(providerText).not.toContain("# Summarize Tool Results");
    expect(providerText).not.toContain("M package.json");
    expect(providerText).not.toContain("## 项目信息");
    expect(providerText).not.toContain("# user_instructions");
  });

  it("renders first-batch dynamic system sections in reference relative order", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      outputStyle: {
        name: "Learning",
        prompt: "Explain tradeoffs while solving the task.",
        keepCodingInstructions: true,
      },
      compact: {
        enabled: true,
        microcompact: {
          enabled: true,
          keepRecentToolResults: 3,
        },
      },
      memoryRoot: "/workspace/.zcode/memory",
      guidanceToolNames: ["AskUserQuestion", "Agent", "Skill", "TodoWrite", "Read", "Edit", "Bash"],
    }).build();

    const stable = String(result.systemMessages[1]?.content ?? "");
    const dynamic = String(result.systemMessages[2]?.content ?? "");
    expect(stable).not.toContain("# Session-specific guidance");
    expect(stable).not.toContain("# Memory");
    expect(stable).not.toContain("# Environment");
    expect(stable).not.toContain("# Context management");
    expect(stable).not.toContain("Write code that reads like the surrounding code");
    expect(stable).not.toContain("For actions that are hard to reverse");
    expect(dynamic).toMatch(/^\n\n# Communicating with the user/);
    expect(dynamic.indexOf("For actions that are hard to reverse")).toBeLessThan(
      dynamic.indexOf("# Memory"),
    );
    // guidance 段在场（Agent + Skill 都在工具表里），且排在 Memory 之前：顺序契约是
    // 「编排 / 能力线索先于记忆」。
    expect(dynamic).toContain("# Session-specific guidance");
    expect(dynamic).toContain("a terminal one can be resumed with SendMessage to its `agentId`");
    expect(dynamic.indexOf("# Session-specific guidance")).toBeLessThan(
      dynamic.indexOf("# Memory"),
    );
    expect(dynamic).not.toContain("`! <command>`");
    expect(dynamic).not.toContain("spawn Agent with subagent_type=Explore");
    // 环境与 Output Style 自 v4 起都不再由 builder 写进 system：环境是运行时公告，
    // Output Style 交给运行时提醒，builder 只把它体现在身份开场句上。
    expect(dynamic).not.toContain("# Environment");
    expect(dynamic).not.toContain("# Output Style: Learning");
    expect(result.sections.some((section) => section.source === "env_info")).toBe(true);
    expect(
      stable.includes(
        'You are an interactive agent that helps users according to your "Output Style"',
      ),
    ).toBe(true);
    expect(dynamic).not.toContain("# Session Guidance");
    expect(dynamic).not.toContain("# Language");
    expect(dynamic).not.toContain("# Function Result Clearing");
    expect(dynamic).not.toContain("# Summarize Tool Results");
    expect(dynamic).not.toContain("Respond in the primary language of the user's current prompt");
    expect(dynamic).not.toContain("old tool results may be cleared");
    expect(dynamic).not.toContain("compactable tool results");
  });

  it("renders the Memory section exactly as the frozen provider fixture", () => {
    const rootDir = "/storage/memories/projects/project-0123456789abcdef/memory";
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      memoryRoot: rootDir,
    }).build();

    const expected = memoryFixture("main-memory-default-index.md").replace(
      "<MEMORY_ROOT>",
      rootDir,
    );
    const memorySection = result.sections.find((section) => section.source === "memory");
    expect(memorySection?.content).toBe(expected);
    // 只数 Memory 段标题本身；`# Memory, notes and feedback` 是另一段。
    expect(String(result.systemMessages[2]?.content ?? "").match(/^# Memory$/gm)).toHaveLength(1);
  });

  it("renders the two project Memory retrieval prompts from the same branch contract", () => {
    const rootDir = "/storage/memories/projects/project-0123456789abcdef/memory";
    const defaultContent = buildMemorySection(rootDir, "default-index")?.content;
    const semanticContent = buildMemorySection(rootDir, "semantic-recall")?.content;
    const pointerParagraph =
      "After writing the file, add a one-line pointer in `MEMORY.md` (`- [Title](file.md) — hook`). `MEMORY.md` is the index loaded into context each session — one line per memory, no frontmatter, never put memory content there.";

    expect(defaultContent).toBe(
      memoryFixture("main-memory-default-index.md").replace("<MEMORY_ROOT>", rootDir),
    );
    expect(semanticContent).toBe(
      memoryFixture("main-memory-semantic-recall.md").replace("<MEMORY_ROOT>", rootDir),
    );
    expect(defaultContent?.replace(`\n${pointerParagraph}\n`, "")).toBe(semanticContent);
  });

  it("renders the Main MEMORY.md index as the exact provider-visible user context source", () => {
    const rootDir = "/storage/memories/projects/project-0123456789abcdef/memory";
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-07-22",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      memoryIndexContent:
        "- [Database test policy](database-test-policy.md) — integration tests use isolated databases",
      memoryRoot: rootDir,
    }).build();

    const expected = memoryFixture("main-memory-index.md").replace(
      "<MEMORY_INDEX_PATH>",
      join(rootDir, "MEMORY.md"),
    );
    const contextPrefix = metaAttachment(result, "context_prefix");
    // v4 起指令公告不再有 `# agentsMd` 外层标题：preamble + 逐文件 `Contents of … (type):` 块。
    expect(contextPrefix).toBe(expected);
    expect(contextPrefix).not.toContain("# claudeMd");
    expect(contextPrefix.match(/user's auto-memory, persists across conversations/g)).toHaveLength(
      1,
    );
    expect(contextPrefix.indexOf("Codebase and user instructions")).toBeLessThan(
      contextPrefix.indexOf("Contents of "),
    );
  });

  it("removes leading frontmatter and top-level HTML comments from Main MEMORY.md", () => {
    const rootDir = "/storage/memories/projects/project-0123456789abcdef/memory";
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-07-22",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      memoryIndexContent: [
        "---",
        "internal: hidden-index-metadata",
        "---",
        "<!-- hidden top-level note -->",
        "- [Database test policy](database-test-policy.md) — integration tests use isolated databases",
        "  <!-- nested list comment remains -->",
        "- [Deployment policy](deployment-policy.md) — approval is required",
        "Keep this inline marker <!-- inline comment remains --> in the index.",
        "```markdown",
        "<!-- fenced comment remains -->",
        "```",
        "",
      ].join("\n"),
      memoryRoot: rootDir,
    }).build();

    const contextPrefix = metaAttachment(result, "context_prefix");
    expect(contextPrefix).not.toContain("hidden-index-metadata");
    expect(contextPrefix).not.toContain("hidden top-level note");
    expect(contextPrefix).toContain(
      "- [Database test policy](database-test-policy.md) — integration tests use isolated databases",
    );
    expect(contextPrefix).toContain("  <!-- nested list comment remains -->");
    expect(contextPrefix).toContain("Keep this inline marker <!-- inline comment remains -->");
    expect(contextPrefix).toContain("```markdown\n<!-- fenced comment remains -->\n```");
  });

  it("renders git snapshot as a session context meta attachment after context management", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      model: contextTestModel,
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
        isGitRepository: true,
        gitBranch: "feature/alignment",
        gitMainBranch: "main",
        gitUser: "ZCode Tester <tester@example.com>",
        gitStatus: "dirty",
        gitStatusLines: [" M package.json"],
        recentCommits: ["abc123 test commit"],
      },
    }).build();

    expect(result.systemMessages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
    ]);

    const dynamicSystem = String(result.systemMessages[2]?.content ?? "");
    const stableBody = String(result.systemMessages[1]?.content ?? "");
    const sessionContext = metaAttachment(result, "session_context");

    expect(stableBody).not.toContain("# Environment");
    expect(stableBody).not.toContain("**Current model**: openai/gpt-5");
    expect(stableBody).not.toContain("**Is a git repository**: yes");
    expect(stableBody).not.toContain("# Context management");
    expect(stableBody).not.toContain("Write code that reads like the surrounding code");
    expect(stableBody).not.toContain("For actions that are hard to reverse");
    expect(dynamicSystem).not.toContain("## Current Environment");
    expect(dynamicSystem).toMatch(/^\n\n# Communicating with the user/);
    expect(dynamicSystem).toContain("For actions that are hard to reverse or outward-facing");
    // v4：环境、模型与 git 快照都是运行时公告，不进 system；git 快照成为 session_context 附件。
    expect(dynamicSystem).not.toContain("# Environment");
    expect(dynamicSystem).not.toContain("- You are powered by the model named openai/gpt-5.");
    expect(dynamicSystem).not.toContain("gitStatus:");
    expect(dynamicSystem).toContain("# Context management");
    expect(dynamicSystem).not.toContain("# Language");
    expect(dynamicSystem).not.toContain("# Function Result Clearing");
    expect(dynamicSystem).not.toContain("# Summarize Tool Results");
    expect(dynamicSystem.indexOf("# Context management")).toBeLessThan(
      dynamicSystem.indexOf(ADDITIONAL_ACT_DONT_REDERIVE_PROMPT),
    );
    expect(dynamicSystem.indexOf(ADDITIONAL_ACT_DONT_REDERIVE_PROMPT)).toBeLessThan(
      dynamicSystem.indexOf(AUTONOMY_APPENDIX_PROMPT),
    );

    // 模型与环境仍是 builder 产出的 section（运行时据此发公告）。
    expect(
      result.sections.find((section) => section.source === "model")?.content,
    ).toBe("You are powered by the model named openai/gpt-5.");
    expect(
      result.sections.find((section) => section.source === "env_info")?.content,
    ).toContain("- Is a git repository: true");

    expect(sessionContext).toContain("# gitStatus");
    expect(sessionContext).toContain("This is the git status at the start of the conversation");
    expect(sessionContext).toContain("Current branch: feature/alignment");
    expect(sessionContext).toContain("Main branch (you will usually use this for PRs): main");
    expect(sessionContext).toContain("Git user: ZCode Tester <tester@example.com>");
    expect(sessionContext).toContain("Status:\n M package.json");
    expect(sessionContext).toContain("Recent commits:\nabc123 test commit");
  });

  it("changes stable intro framing when an output style is active", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      outputStyle: {
        name: "Learning",
        prompt: "Explain tradeoffs while solving the task.",
        keepCodingInstructions: true,
      },
    }).build();

    const stableBody = String(result.systemMessages[1]?.content ?? "");
    expect(stableBody).toContain(
      'You are an interactive agent that helps users according to your "Output Style", which describes how you should respond to user queries.',
    );
    expect(stableBody).not.toContain("You help the user with software engineering work");
    expect(stableBody).toContain("# Harness");
    expect(stableBody).not.toContain("# Session-specific guidance");
    expect(stableBody).not.toContain("# Environment");
    expect(stableBody).not.toContain("# Context management");
    expect(stableBody).not.toContain("Write code that reads like the surrounding code");
    expect(stableBody).not.toContain("For actions that are hard to reverse");
    const dynamicSystem = String(result.systemMessages[2]?.content ?? "");
    expect(dynamicSystem).toMatch(/^\n\n# Communicating with the user/);
    expect(dynamicSystem).toContain("For actions that are hard to reverse or outward-facing");
    expect(dynamicSystem).not.toContain("# Session-specific guidance");
    expect(dynamicSystem).not.toContain("# Environment");
    expect(dynamicSystem).toContain("# Context management");
  });

  it("keeps the stable harness and communication when an output style replaces coding instructions", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      outputStyle: {
        name: "Custom",
        prompt: "Use the custom response style.",
        keepCodingInstructions: false,
      },
    }).build();

    const stableBody = String(result.systemMessages[1]?.content ?? "");
    const dynamicSystem = String(result.systemMessages[2]?.content ?? "");

    expect(stableBody).toContain("# Harness");
    expect(stableBody).toContain("Tools run behind a user-selected permission mode");
    expect(dynamicSystem.startsWith(`\n\n${EXPECTED_COMMUNICATION_PROMPT}`)).toBe(true);
    expect(dynamicSystem).toContain("For actions that are hard to reverse or outward-facing");
    // Output Style 正文自 v4 起由运行时提醒发送，builder 不再产出该 system 段。
    expect(dynamicSystem).not.toContain("# Output Style");
  });

  it("does not render legacy language guidance in the default dynamic block", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
    }).build();

    const dynamic = String(result.systemMessages[2]?.content ?? "");
    expect(dynamic).not.toContain("# Language");
    expect(dynamic).not.toContain("Respond in the primary language of the user's current prompt");
    expect(dynamic).not.toContain("Respond in 日本語");
    expect(dynamic).not.toContain("Respond in English");
    expect(dynamic).not.toContain("Respond in Chinese");
  });

  it("does not render legacy compact guidance when global compact is disabled", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      compact: { enabled: false },
    }).build();

    const dynamic = String(result.systemMessages[2]?.content ?? "");
    expect(dynamic).not.toContain("# Function Result Clearing");
    expect(dynamic).not.toContain("# Summarize Tool Results");
  });

  it("does not render legacy compact guidance when only microcompact is disabled", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      compact: { enabled: true, microcompact: { enabled: false } },
    }).build();

    const dynamic = String(result.systemMessages[2]?.content ?? "");
    expect(dynamic).not.toContain("# Function Result Clearing");
    expect(dynamic).not.toContain("# Summarize Tool Results");
  });

  it("renders stable system sections before dynamic sections and emits meta user context after system", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-05-04",
      envInfo: {
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
      },
      userInstructions: {
        filePath: "/workspace/AGENTS.md",
        fileName: "AGENTS.md",
        content: "local AGENTS payload",
        bytesRead: 20,
        sizeBytes: 20,
        truncated: false,
      },
      projectContext: {
        type: "node",
        packageManager: "pnpm",
        scripts: {
          test: "vitest",
        },
      },
    }).build();

    expect(result.systemMessages).toHaveLength(3);
    expect(result.systemMessages[0]?.role).toBe("system");
    expect(result.systemMessages[0]?.cacheControl).toBeUndefined();
    expect(result.systemMessages[1]?.role).toBe("system");
    expect(result.systemMessages[1]?.cacheControl).toEqual({ type: "ephemeral" });
    expect(result.systemMessages[2]?.role).toBe("system");
    expect(result.systemMessages[2]?.cacheControl).toEqual({ type: "ephemeral" });
    expect(result.metaUserAttachments.map((attachment) => attachment.source)).toEqual([
      "context_prefix",
    ]);

    const cliPrefix = result.systemMessages[0]?.content ?? "";
    const stableBody = result.systemMessages[1]?.content ?? "";
    const dynamicSystem = result.systemMessages[2]?.content ?? "";
    const meta = metaAttachment(result, "context_prefix");
    expect(cliPrefix).toBe("You are ZCode, an interactive agent");
    expect(stableBody).not.toContain("# Agent Identity");
    expect(stableBody).toMatch(/^\n?You are an agent working with the user toward their goals/);
    expect(stableBody).not.toContain("You are ZCode, an interactive agent");
    expect(stableBody).toContain("# Harness");
    expect(stableBody).not.toContain("# Session-specific guidance");
    expect(stableBody).not.toContain("# Environment");
    expect(stableBody).not.toContain("# Context management");
    expect(stableBody).not.toContain("# Task Behavior");
    expect(stableBody).not.toContain("# Risky Actions");
    expect(stableBody).not.toContain("# Communication Style");
    expect(stableBody).not.toContain("## Current Environment");
    expect(dynamicSystem).not.toContain("## Current Environment");
    expect(dynamicSystem).toMatch(/^\n\n# Communicating with the user/);
    expect(dynamicSystem).toContain("For actions that are hard to reverse or outward-facing");
    expect(dynamicSystem).not.toContain("# Session-specific guidance");
    // 环境与模型自 v4 起由运行时按当前事实宣告；builder 只保留 section 作开关与用量统计。
    expect(result.sections.some((section) => section.source === "env_info")).toBe(true);
    expect(dynamicSystem).not.toContain("# Environment");
    expect(dynamicSystem).toContain("# Context management");
    expect(stableBody).not.toContain("local AGENTS payload");
    expect(meta).not.toContain("<system-reminder>");
    expect(meta).toContain("Codebase and user instructions are shown below.");
    expect(meta).toContain("Contents of /workspace/AGENTS.md");
    expect(meta).not.toContain("# claudeMd");
    expect(meta).not.toContain("# user_instructions");
    expect(meta).toContain("local AGENTS payload");
    expect(meta).not.toContain("Project context:");
    expect(meta).not.toContain("Project type: Node.js");
    expect(meta).not.toContain("Package manager: pnpm");
    expect(meta).not.toContain("`test`: vitest");
    expect(meta).not.toContain("## 项目信息");
    // v4 起日期是独立的运行时公告（current_date section），不再折进指令 carrier。
    const dateSection = result.sections.find((section) => section.source === "current_date");
    expect(dateSection?.content).toBe("Today's date is 2026-05-04.");
    expect(result.metaUserAttachments.map((attachment) => attachment.content).join("\n")).not.toContain(
      "Today's date",
    );
    expect(meta).not.toContain("</system-reminder>");

    const sectionTargets = result.sections.map((section) => ({
      name: section.name,
      injectionTarget: section.injectionTarget,
      cacheHint: section.cacheHint,
    }));
    expect(sectionTargets.slice(0, 4)).toEqual([
      { name: "CLI Prefix", injectionTarget: "system", cacheHint: "stable" },
      { name: "Agent Identity", injectionTarget: "system", cacheHint: "stable" },
      { name: "Dynamic Behavior", injectionTarget: "system", cacheHint: "dynamic" },
      { name: "Context Management", injectionTarget: "system", cacheHint: "dynamic" },
    ]);
    expect(sectionTargets).toEqual(
      expect.arrayContaining([
        { name: "Environment Info", injectionTarget: "meta_user", cacheHint: "dynamic" },
        { name: "Context Management", injectionTarget: "system", cacheHint: "dynamic" },
        { name: "Request User Context", injectionTarget: "meta_user", cacheHint: "dynamic" },
        { name: "Current Date", injectionTarget: "meta_user", cacheHint: "dynamic" },
      ]),
    );
  });

  it("renders merged user default and workspace instructions in request user context", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-05-04",
      envInfo: {
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
      },
      userInstructions: {
        filePath: "/workspace/AGENTS.md",
        fileName: "AGENTS.md",
        content: "default instructions\n\nworkspace instructions",
        bytesRead: 43,
        sizeBytes: 43,
        truncated: false,
        sources: [
          {
            scope: "user",
            filePath: "/Users/test/.zcode/AGENTS.md",
            fileName: "AGENTS.md",
            content: "default instructions",
            bytesRead: 20,
            sizeBytes: 20,
            truncated: false,
          },
          {
            scope: "workspace",
            filePath: "/workspace/AGENTS.md",
            fileName: "AGENTS.md",
            content: "workspace instructions",
            bytesRead: 22,
            sizeBytes: 22,
            truncated: false,
          },
        ],
      },
    }).build();

    const meta = metaAttachment(result, "context_prefix");
    expect(meta).toContain("Codebase and user instructions are shown below.");
    expect(meta).not.toContain("# claudeMd");
    expect(meta).toContain(
      "Contents of /Users/test/.zcode/AGENTS.md (user's private global instructions for all projects):",
    );
    expect(meta).toContain(
      "Contents of /workspace/AGENTS.md (project instructions, checked into the codebase):",
    );
    expect(meta.indexOf("default instructions")).toBeLessThan(
      meta.indexOf("workspace instructions"),
    );
    expect(meta.indexOf("Codebase and user instructions")).toBeLessThan(
      meta.indexOf("default instructions"),
    );
  });

  it("renders only the currentDate section when request user context has no content", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-05-04",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
    }).build();

    expect(result.systemMessages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
    ]);
    // 没有指令文件就不发 context_prefix；日期是独立 section，由运行时公告。
    expect(result.metaUserAttachments).toEqual([]);
    const dateSection = result.sections.find((section) => section.source === "current_date");
    expect(dateSection?.content).toBe("Today's date is 2026-05-04.");
    expect(dateSection?.injectionTarget).toBe("meta_user");
  });

  it("does not render projectContext-only content without user instructions", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-05-04",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      projectContext: {
        type: "node",
        packageManager: "pnpm",
        scripts: {
          build: "pnpm build",
        },
      },
    }).build();

    const meta = metaAttachment(result, "context_prefix");
    expect(meta).toBe("");
    expect(meta).not.toContain("Project context:");
    expect(meta).not.toContain("Project type: Node.js");
    expect(meta).not.toContain("Package manager: pnpm");
    expect(meta).not.toContain("`build`: pnpm build");
    expect(meta).not.toContain("Contents of ");
    expect(meta).not.toContain("## 项目信息");
    expect(
      result.sections.find((section) => section.source === "current_date")?.content,
    ).toBe("Today's date is 2026-05-04.");
  });

  it("renders a resolved instruction source as an instruction block", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-05-04",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      userInstructions: {
        filePath: "/workspace/CLAUDE.md",
        fileName: "CLAUDE.md",
        content: "Workspace resolved instruction payload",
        bytesRead: 35,
        sizeBytes: 35,
        truncated: false,
      },
    }).build();

    const meta = metaAttachment(result, "context_prefix");
    expect(meta).toContain("Codebase and user instructions are shown below.");
    expect(meta).not.toContain("# claudeMd");
    expect(meta).toContain(
      "Contents of /workspace/CLAUDE.md (project instructions, checked into the codebase):",
    );
    expect(meta).toContain("Workspace resolved instruction payload");
    expect(meta).not.toContain("# user_instructions");
    expect(meta.toLowerCase()).not.toContain("# agentsmd");
    expect(meta.indexOf("Codebase and user instructions")).toBeLessThan(
      meta.indexOf("Contents of "),
    );
  });

  it("does not emit an empty meta user message", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
    }).build();

    expect(result.systemMessages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
    ]);
    expect(result.metaUserAttachments).toEqual([]);
    expect(result.systemMessages[0]?.content).toBe("You are ZCode, an interactive agent");
    expect(result.systemMessages[1]?.content).not.toContain("# Agent Identity");
    expect(result.systemMessages[1]?.content).toMatch(
      /^\n?You are an agent working with the user toward their goals/,
    );
    expect(result.systemMessages[1]?.content).toContain("# Harness");
    expect(result.systemMessages[1]?.content).not.toContain("# Session-specific guidance");
    expect(result.systemMessages[1]?.content).not.toContain("# Environment");
    expect(result.systemMessages[1]?.content).not.toContain("# Context management");
    expect(result.systemMessages[1]?.content).not.toContain("# Communication Style");
    expect(result.systemMessages[1]?.content).not.toContain(
      "Write code that reads like the surrounding code",
    );
    expect(result.systemMessages[1]?.content).not.toContain("For actions that are hard to reverse");
    expect(result.systemMessages[2]?.content).toMatch(/^\n\n# Communicating with the user/);
    expect(result.systemMessages[2]?.content).toContain(
      "For actions that are hard to reverse or outward-facing",
    );
    expect(result.systemMessages[2]?.content).not.toContain("# Session-specific guidance");
    expect(result.systemMessages[2]?.content).not.toContain("# Language");
    expect(result.systemMessages[2]?.content).not.toContain("# Function Result Clearing");
    expect(result.systemMessages[2]?.content).not.toContain("# Summarize Tool Results");
    expect(result.systemMessages[2]?.content).not.toContain("## Current Environment");
    expect(result.systemMessages[2]?.content).not.toContain("# Environment");
    expect(result.sections.some((section) => section.source === "env_info")).toBe(true);
    expect(result.systemMessages[2]?.content).toContain("# Context management");
  });

  it("does not mirror registered tools into prompt context", () => {
    const registry = createToolRegistry();
    registry.register(readToolEntry);

    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
    })
      .setToolRegistry(registry)
      .build();

    const promptContext = [
      ...result.systemMessages.map((message) => String(message.content ?? "")),
      ...result.metaUserAttachments.map((attachment) => attachment.content),
    ].join("\n");

    expect(result.sections.map((section) => section.source)).not.toContain("tools");
    expect(promptContext).not.toContain("## Available Tools");
    expect(promptContext).not.toContain("### Read");
    expect(promptContext).not.toContain("Read-only:");
  });

  it("keeps the skill listing out of the builder and only adds the slash skill guidance", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      currentDate: "2026-05-04",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      guidanceToolNames: ["Skill"],
      skills: {
        diagnostics: [],
        totalDiscovered: 1,
        skills: [
          {
            name: "demo-skill",
            description: "Use this for demos",
            path: "/workspace/.zcode/skills/demo/SKILL.md",
            directory: "/workspace/.zcode/skills/demo",
            rootPath: "/workspace/.zcode/skills",
            scope: "project",
            source: "zcode",
            safeToAutoLoad: true,
            frontmatterKeys: [],
            policy: { allowImplicitInvocation: true },
          },
        ],
      },
    }).build();

    expect(result.systemMessages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "system",
    ]);
    // 列表由 runtime 的 skills_listing 收集器追加增量；builder 不再渲染（docs/skills-live-catalog.md）。
    expect(result.metaUserAttachments).toEqual([]);
    expect(result.sections.map((section) => section.content).join("\n")).not.toContain(
      "The following skills are available",
    );
    expect(result.systemMessages[0]?.content).not.toContain("demo-skill");
    expect(result.systemMessages[2]?.content).toContain("# Session-specific guidance");
    expect(result.systemMessages[2]?.content).toContain("When the user types `/<skill-name>`");
    expect(result.systemMessages[2]?.content).not.toContain("`! <command>`");
    expect(result.systemMessages[2]?.content).not.toContain(
      "spawn Agent with subagent_type=Explore",
    );
    expect(result.systemMessages[2]?.content).not.toContain(
      "Use the Agent tool with specialized agents",
    );
    expect(metaAttachment(result, "context_prefix")).toBe("");
    expect(
      result.sections.find((section) => section.source === "current_date")?.content,
    ).toBe("Today's date is 2026-05-04.");
  });

  it("does not mirror available subagents into meta user context", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux 6.6.0",
        nodeVersion: "v24.14.0",
      },
      agentProfiles: [
        {
          name: "zcode-reviewer",
          description: "检查实现边界。",
          source: "user",
          systemPrompt: "只输出中文。",
          tools: ["Read"],
        },
      ],
    }).build();

    const providerContextText = [
      ...result.systemMessages.map((message) => String(message.content)),
      ...result.metaUserAttachments.map((attachment) => attachment.content),
    ].join("\n");

    expect(result.metaUserAttachments.map((attachment) => attachment.source)).not.toContain(
      "subagents" as ContextMetaUserAttachmentSource,
    );
    expect(providerContextText).not.toContain("Available agent types");
    expect(providerContextText).not.toContain("zcode-reviewer");
  });

  it("lists additional directory paths immediately after the primary working directory", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      additionalDirectories: ["/work/backend", "C:\\work\\shared folder"],
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux",
        nodeVersion: "v24",
      },
    }).build();

    const environment = result.sections.find((section) => section.source === "env_info");
    expect(environment?.content).toContain(
      " - Primary working directory: /workspace\n - Additional working directories:\n  - /work/backend\n  - C:\\work\\shared folder\n",
    );
    expect(environment?.content).toContain(" - Is a git repository: false");
    // 环境是运行时公告：builder 只产出 section，不把它塞进 system 或附件。
    expect(environment?.injectionTarget).toBe("meta_user");
    expect(
      result.systemMessages.some((message) =>
        String(message.content).includes(environment!.content),
      ),
    ).toBe(false);
  });

  it("keeps the environment prompt unchanged for an absent or empty additional directory list", () => {
    const config = {
      workingDirectory: "/workspace",
      envInfo: {
        cwd: "/workspace",
        platform: "linux",
        shell: "bash",
        osVersion: "Linux",
        nodeVersion: "v24",
      },
    };
    const original = createContextBuilder(config).build();
    const empty = createContextBuilder({ ...config, additionalDirectories: [] }).build();

    expect(empty).toEqual(original);
    expect(
      original.sections.find((section) => section.source === "env_info")?.content,
    ).not.toContain("Additional working directories");
  });

  it("renders environment info copy in English", () => {
    const section = buildEnvInfoSection({
      cwd: "/workspace",
      platform: "darwin",
      shell: "zsh",
      osVersion: "Darwin 25.4.0",
      nodeVersion: "v24.14.0",
      isGitRepository: true,
      gitBranch: "main",
      gitMainBranch: "main",
      gitUser: "ZCode Tester <tester@example.com>",
      gitStatus: "clean",
      gitStatusLines: [],
      recentCommits: ["abc123 test commit"],
    });

    expect(section.content).toContain("# Environment");
    expect(section.content).toContain("- Primary working directory: /workspace");
    expect(section.content).not.toContain("Node version");
    expect(section.content).toContain("- Is a git repository: true");
    expect(section.content).not.toContain("**Git status snapshot**");
    expect(section.content).not.toContain("**Main branch**: main");
    expect(section.content).not.toContain("**Git user**");
    expect(section.content).not.toContain("### Recent commits");
    expect(section.content).not.toContain("当前环境");
    expect(section.content).not.toContain("工作目录");

    const nonGitSection = buildEnvInfoSection({
      cwd: "/workspace",
      platform: "darwin",
      shell: "zsh",
      osVersion: "Darwin 25.4.0",
      nodeVersion: "v24.14.0",
      isGitRepository: false,
    });
    expect(nonGitSection.content).toContain("- Is a git repository: false");
    expect(nonGitSection.content).not.toContain("not a git repository");
    expect(nonGitSection.content).not.toContain("- **Git**:");
  });

  it("renders git snapshot copy as a session context attachment", () => {
    const section = buildGitSystemContextSection({
      cwd: "/workspace",
      platform: "darwin",
      shell: "zsh",
      osVersion: "Darwin 25.4.0",
      nodeVersion: "v24.14.0",
      isGitRepository: true,
      gitBranch: "feat/trajectory",
      gitMainBranch: "staging",
      gitUser: "Dev User",
      gitStatus: "dirty",
      gitStatusLines: [
        "M docs/notes/prompt-assembly-notes.md",
        " M docs/notes/tool-descriptions-notes.md",
        " M packages/contracts/src/tools/ask-user-question.ts",
        "?? docs/plan/tool-prompt-plan.md",
      ],
      recentCommits: [
        "ed2cac59d Merge branch 'feat/trajectory' of https://git.example.invalid/codegeex/z-code into feat/trajectory",
        "07957b58c chore: update doc",
      ],
    });

    expect(section?.source).toBe("session_context");
    expect(section?.content).toBe(
      [
        "As you answer the user's questions, you can use the following context:",
        [
          "# gitStatus\nThis is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
          "",
          "Current branch: feat/trajectory",
          "",
          "Main branch (you will usually use this for PRs): staging",
          "",
          "Git user: Dev User",
          "",
          "Status:\nM docs/notes/prompt-assembly-notes.md\n M docs/notes/tool-descriptions-notes.md\n M packages/contracts/src/tools/ask-user-question.ts\n?? docs/plan/tool-prompt-plan.md",
          "",
          "Recent commits:\ned2cac59d Merge branch 'feat/trajectory' of https://git.example.invalid/codegeex/z-code into feat/trajectory\n07957b58c chore: update doc",
        ].join("\n"),
        "",
        "ZCode attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
      ].join("\n"),
    );
    expect(
      buildGitSystemContextSection({
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
        isGitRepository: true,
      })?.content,
    ).toContain("Status:\n(unknown)");
    expect(
      buildGitSystemContextSection({
        cwd: "/workspace",
        platform: "darwin",
        shell: "zsh",
        osVersion: "Darwin 25.4.0",
        nodeVersion: "v24.14.0",
        isGitRepository: false,
        gitStatus: "not_repo",
      }),
    ).toBeNull();
  });

  it("renders an empty recent commits block without placeholder text", () => {
    const section = buildGitSystemContextSection({
      cwd: "/workspace",
      platform: "darwin",
      shell: "zsh",
      osVersion: "Darwin 25.4.0",
      nodeVersion: "v24.14.0",
      isGitRepository: true,
      gitBranch: "feat/trajectory",
      gitMainBranch: "main",
      gitStatus: "clean",
      gitStatusLines: [],
      recentCommits: [],
    });

    expect(section?.content).toContain("Recent commits:\n");
    expect(section?.content).not.toContain("Recent commits:\n(none)");
  });

  it("renders the fixed ZCode CLI prefix and identity body without duplication", () => {
    const prefixSection = buildCliPrefixSection();
    const identitySection = buildIdentitySection();

    expect(prefixSection.content).toBe("You are ZCode, an interactive agent");
    expect(identitySection.content).toMatch(
      /^\n?You are an agent working with the user toward their goals/,
    );
    expect(identitySection.content).not.toContain("# Agent Identity");
    expect(identitySection.content).not.toContain("You are ZCode, an interactive agent");
    expect(`${prefixSection.content}\n${identitySection.content}`).not.toContain("${");
    expect(`${prefixSection.content}\n${identitySection.content}`).not.toContain("an AI assistant");
  });

  it("includes compact stable body boundaries", () => {
    const section = buildIdentitySection();

    expect(section.content).toMatch(
      /^\n?You are an agent working with the user toward their goals/,
    );
    expect(section.content).not.toContain("# Agent Identity");
    expect(section.content).toContain("# Harness");
    expect(section.content).toContain("IMPORTANT:");
    expect(section.content).toContain("authorized security testing");
    expect(section.content).toContain("Tools run behind a user-selected permission mode");
    expect(section.content).toContain(
      "The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.",
    );
    expect(section.content).not.toContain(
      "<system-reminder> tags in messages and tool results are injected by the harness",
    );
    expect(section.content).not.toContain("Write code that reads like the surrounding code");
    expect(section.content).not.toContain("For actions that are hard to reverse");
    expect(section.content).not.toContain("Report results plainly");
    expect(section.content).not.toContain("# Session-specific guidance");
    expect(section.content).not.toContain("`! <command>`");
    expect(section.content).not.toContain("`/<skill-name>`");
    expect(section.content).not.toContain("# Task Behavior");
    expect(section.content).not.toContain("# Risky Actions");
    expect(section.content).not.toContain("# Communication Style");
  });

  it("includes slash skill guidance in the available-skills metadata", () => {
    const content = buildSkillsContent(
      [
        {
          name: "demo-skill",
          description: "Use this for demos",
          path: "/workspace/.zcode/skills/demo/SKILL.md",
          directory: "/workspace/.zcode/skills/demo",
          rootPath: "/workspace/.zcode/skills",
          scope: "project",
          source: "zcode",
          safeToAutoLoad: true,
          frontmatterKeys: [],
          policy: { allowImplicitInvocation: true },
        },
      ],
      DEFAULT_SKILL_METADATA_BUDGET,
    );

    expect(content).not.toContain("`/<skill-name>`");
    expect(content).not.toContain("Do not guess missing skill names.");
  });

  it("shows plugin-qualified skill names in the available-skills metadata", () => {
    const content = buildSkillsContent(
      [
        {
          name: "test-driven-development",
          description: "Use this for TDD workflows",
          pluginName: "superpowers",
          qualifiedName: "superpowers:test-driven-development",
          path: "/plugins/superpowers/skills/test-driven-development/SKILL.md",
          directory: "/plugins/superpowers/skills/test-driven-development",
          rootPath: "/plugins/superpowers/skills",
          scope: "system",
          source: "plugin",
          safeToAutoLoad: true,
          frontmatterKeys: [],
          policy: { allowImplicitInvocation: true },
        },
      ],
      DEFAULT_SKILL_METADATA_BUDGET,
    );

    expect(content).toContain("superpowers:test-driven-development");
    expect(content).toContain("also loadable as test-driven-development");
  });
});

// ── 工作流子代理身份（docs/dynamic-workflow/authoring.md「The system prompt」）──
//
// persona 不再整段替换子代理的系统提示：基座段（CLI prefix、安全行、Harness、memory）保留，
// 交互式身份换成工作流子代理契约，persona 叠加其上；面向「与用户对话」的三段（desktop、
// Dynamic Behavior、session guidance）跳过。
describe("context builder — workflow actor identity", () => {
  const envInfo = {
    cwd: "/workspace",
    platform: "linux",
    shell: "bash",
    osVersion: "Linux 6.6.0",
    nodeVersion: "v24.14.0",
  } as const;

  function systemText(config: Parameters<typeof createContextBuilder>[0]): string {
    return createContextBuilder(config)
      .build()
      .systemMessages.map((message) => String(message.content))
      .join("\n");
  }

  it("stacks the persona on the harness contract instead of replacing the base prompt", () => {
    const text = systemText({
      workingDirectory: "/workspace",
      envInfo,
      presentationSurface: "zcode_desktop",
      guidanceToolNames: ["Skill", "Read"],
      workflowActor: { name: "reviewer", persona: "You are a strict reviewer." },
    });

    // 开场句 → persona → 安全行 → Harness → 契约，且顺序固定。
    const opening = text.indexOf(
      'You are a subagent inside a dynamic workflow run, named "reviewer".',
    );
    const persona = text.indexOf("You are a strict reviewer.");
    const security = text.indexOf("IMPORTANT: Assist with authorized security testing");
    const harness = text.indexOf("# Harness");
    const contract = text.indexOf("# Working inside a workflow");
    expect(opening).toBeGreaterThanOrEqual(0);
    expect(opening).toBeLessThan(persona);
    expect(persona).toBeLessThan(security);
    expect(security).toBeLessThan(harness);
    expect(harness).toBeLessThan(contract);

    // 基座里保住的纪律。
    expect(text).toContain("Reference code as `file_path:line_number`");
    expect(text).toContain("Report outcomes faithfully");
    expect(text).toContain("call `escalate`");
    expect(text).toContain("`submit_result`");

    // 交互式身份与面向用户对话的三段不在。
    expect(text).not.toContain("interactive ZCode agent that helps users");
    expect(text).not.toContain("# Communicating with the user");
    expect(text).not.toContain("For actions that are hard to reverse");
    expect(text).not.toContain("# Session-specific guidance");
    expect(text).not.toContain("ZCode Desktop");
    // 后续段照常（环境自 v4 起改由运行时公告，不再进 system）。
    expect(text).toContain("# Context management");
  });

  it("omits the named clause and the persona block when the actor has neither", () => {
    const text = systemText({
      workingDirectory: "/workspace",
      envInfo,
      workflowActor: {},
    });
    expect(text).toContain(
      "You are a subagent inside a dynamic workflow run. A script created you",
    );
    expect(text).not.toContain('named "');
    expect(text).toContain("# Working inside a workflow");
    expect(text).not.toContain("interactive ZCode agent");
  });

  // 产物（docs/dynamic-workflow/authoring.md「The system prompt」）：子代理仍然没有任何产物工具
  // （只有脚本能发布），但被指名输出路径时必须写到那里并把路径交回来——脚本据此发布给用户。
  it("routes a named output path back through the result instead of forbidding files outright", () => {
    const text = systemText({ workingDirectory: "/workspace", envInfo, workflowActor: {} });

    expect(text).toContain(
      "Do not write report or summary files on your own initiative; findings go in the result. When the ask names an output path, write exactly there and return that path in the result — the script publishes it to the user.",
    );
    // 旧句子（无条件劝阻）不得残留：它与「按 ask 指名的路径写文件」直接冲突。
    expect(text).not.toContain("Do not write report or summary files unless the ask tells you to");
    // 子代理仍然没有产物工具：提示里不出现任何 `artifact.*` 的调用面。
    expect(text).not.toContain("artifact.file");
    expect(text).not.toContain("PublishArtifact");
  });

  // 2026-09-05 追记（docs/dynamic-workflow/authoring.md）：实盘零工具的子代理被
  // 「cite what you read or ran」逼去找它没有的工具，发出 `escalate("placeholder")`。修法：先说死
  // 工具面，再说证据从哪来。2026-09-12 起 persona 没有工具档位（docs/dynamic-workflow/authoring.md），
  // 契约只有一份文本。
  it("drops the interactive CLI prefix: the subagent identity is the first system line", () => {
    const result = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      workflowActor: { name: "judge" },
    }).build();
    const first = String(result.systemMessages[0]?.content);
    expect(
      first.startsWith('You are a subagent inside a dynamic workflow run, named "judge".'),
    ).toBe(true);
    expect(result.sections.map((section) => section.source)).not.toContain("cli_prefix");
    expect(result.systemMessages.map((m) => String(m.content)).join("\n")).not.toContain(
      "You are ZCode, an interactive agent",
    );
  });

  it("states the tool surface and the read-or-ran standard for every actor", () => {
    const text = systemText({ workingDirectory: "/workspace", envInfo, workflowActor: {} });
    expect(text).toContain("You have the regular working tools");
    expect(text).toContain("There is no tool that asks a person anything.");
    expect(text).toContain(
      "Ground every claim in something you read or ran in this session, or in the material the ask gave you, and say which",
    );
    expect(text).toContain("A check counts as passed only if you executed it here");
    // 2026-09-08 追记：跑 ask 点名的检查，不拿更快的替身顶替。
    expect(text).toContain("Run the check an ask names rather than a faster substitute");
    // 档位时代的两句不得残留（docs/dynamic-workflow/authoring.md）。
    expect(text).not.toContain("read-only");
    expect(text).not.toContain("a capability your tools do not give you");
  });

  it("sends the custom system prompt as given without trimming", () => {
    const custom = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      customSystemPrompt: "  Keep it short.\n",
    }).build();
    // 自定义 prompt 原样发送；开头的 \n 是本块左边界（OpenAI 兼容拼接）。
    expect(custom.systemMessages[1]?.content).toBe("\n  Keep it short.\n");

    const blank = createContextBuilder({
      workingDirectory: "/workspace",
      envInfo,
      customSystemPrompt: " \n",
    }).build();
    expect(blank.sections.some((section) => section.source === "custom_system_prompt")).toBe(false);
  });

  it("refuses workflowActor together with customSystemPrompt", () => {
    expect(() =>
      createContextBuilder({
        workingDirectory: "/workspace",
        envInfo,
        customSystemPrompt: "You are concise.",
        workflowActor: { persona: "You review." },
      }).build(),
    ).toThrow(/mutually exclusive/);
  });

  it("leaves the interactive identity byte-identical after the shared-helper refactor", () => {
    const text = systemText({ workingDirectory: "/workspace", envInfo });
    expect(text).toContain(
      "\nYou are an agent working with the user toward their goals, using your own judgment along the way.\n\nIMPORTANT: Assist with authorized security testing",
    );
    expect(text).toContain("\n\n# Harness\n - Text you output outside of tool use");
  });

  it("emits the subagent collaboration rules only when the Agent tool is registered", () => {
    // 子代理 runtime 不注册 Agent（不允许套娃），那它不该被「派发即句柄」这套规则念叨。
    expect(
      systemText({ workingDirectory: "/workspace", envInfo, guidanceToolNames: [] }),
    ).not.toContain("# Session-specific guidance");
    const withAgent = systemText({
      workingDirectory: "/workspace",
      envInfo,
      guidanceToolNames: ["Agent", "Read"],
    });
    expect(withAgent).toContain("# Session-specific guidance");
    // 续跑优先是本 fork 的核心口径：终态子代理不是没了，而是同一会话可续（spec
    // core/spec/subagent-continuation-copy.md）。
    expect(withAgent).toContain("a terminal one can be resumed with SendMessage to its `agentId`");
    expect(withAgent).not.toContain("Use the Agent tool with specialized agents");
  });
});
