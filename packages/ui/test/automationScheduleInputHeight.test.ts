import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const editViewSource = await readFile(
  new URL("../src/settings/AutomationEditView.tsx", import.meta.url),
  "utf8",
);

describe("automation schedule input height", () => {
  it("keeps the main row at 36px and moves start/end/catch-up into the summary dialog", () => {
    const readOnlyStart = editViewSource.indexOf("{preserveSessionCreatedSchedule ? (");
    const addScheduleStart = editViewSource.indexOf("{scheduleRemoved ? (", readOnlyStart);
    const selectedScheduleStart = editViewSource.indexOf(
      "调度栏原先使用 min-height",
      addScheduleStart,
    );
    const selectedScheduleEnd = editViewSource.indexOf(
      "<AutomationScheduleOptionsDialog",
      selectedScheduleStart,
    );

    expect(readOnlyStart).toBeGreaterThanOrEqual(0);
    expect(addScheduleStart).toBeGreaterThan(readOnlyStart);
    expect(selectedScheduleStart).toBeGreaterThan(addScheduleStart);
    expect(selectedScheduleEnd).toBeGreaterThan(selectedScheduleStart);

    const readOnlySource = editViewSource.slice(readOnlyStart, addScheduleStart);
    const addScheduleSource = editViewSource.slice(addScheduleStart, selectedScheduleStart);
    const selectedScheduleSource = editViewSource.slice(selectedScheduleStart, selectedScheduleEnd);

    expect(readOnlySource).toContain("relative flex h-9 items-center overflow-hidden");
    expect(addScheduleSource).toContain("flex h-9 w-full items-center");
    expect(selectedScheduleSource).toContain("relative flex h-9 flex-nowrap items-center");
    expect(selectedScheduleSource).toContain(
      "rounded-xl border border-input-border bg-input py-1 pl-[7px]",
    );
    expect(selectedScheduleSource).toContain(
      "h-auto min-w-24 rounded-full border-0 bg-hover py-px",
    );
    expect(selectedScheduleSource).toContain(
      "inline-flex h-auto items-center gap-0.5 rounded-full bg-hover py-px",
    );

    // 主行只保留可编辑控件；第二行是一句话摘要按钮，开始/结束/补跑全部移入弹窗。
    const secondRowStart = selectedScheduleSource.indexOf("第二行：一句话摘要");
    const secondRowEnd = selectedScheduleSource.indexOf("{oneShotScheduleInvalid", secondRowStart);
    expect(secondRowStart).toBeGreaterThan(0);
    expect(secondRowEnd).toBeGreaterThan(secondRowStart);
    const scheduleBarSource = selectedScheduleSource.slice(0, secondRowStart);
    const summarySource = selectedScheduleSource.slice(secondRowStart, secondRowEnd);

    expect(scheduleBarSource).not.toContain("bg-[#363636]");
    expect(scheduleBarSource).not.toContain("bg-[#404040]");
    expect(scheduleBarSource).not.toContain("h-5");
    expect(scheduleBarSource).not.toContain("h-7");
    expect(scheduleBarSource).not.toContain("rounded-md");
    expect(scheduleBarSource).not.toContain("rounded-[8px]");
    expect(scheduleBarSource).toContain("overflow-hidden");
    expect(scheduleBarSource).toContain("automations.schedule.timezone.local");
    expect(scheduleBarSource).not.toContain("min-h-9");
    expect(scheduleBarSource).not.toContain("flex-wrap");
    expect(scheduleBarSource).not.toContain("basis-full");
    // 主行不再内联预览文本，也不再出现结束/补跑控件。
    expect(scheduleBarSource).not.toContain("TID_AUTOMATION_SCHEDULE_PREVIEW");
    expect(scheduleBarSource).not.toContain("automations.form.ends.maxRunsPrefix");
    expect(scheduleBarSource).not.toContain("catchUpMissed");

    expect(summarySource).toContain("TID_AUTOMATION_SCHEDULE_OPTIONS_OPEN");
    expect(summarySource).toContain("TID_AUTOMATION_SCHEDULE_PREVIEW");
    expect(summarySource).toContain("automations.schedule.summary.edit");
    expect(summarySource).toContain("AutomationChevronDownIcon");
    expect(summarySource).not.toContain("EndDatePicker");
    expect(summarySource).not.toContain("automations.form.start.label");
    expect(summarySource).not.toContain("automations.form.ends.label");
    expect(summarySource).not.toContain("automations.form.catchUp.label");
    expect(summarySource).not.toContain("TID_AUTOMATION_START_DATE_PICK");
  });

  it("Task title 与所有 Schedule 状态使用全局 Input 描边", () => {
    expect(editViewSource).toContain('"h-9 rounded-xl bg-input px-3 text-foreground"');
    expect(editViewSource).not.toContain("rounded-lg border-transparent bg-card px-2");
    expect(editViewSource).toContain(
      "relative flex h-9 items-center overflow-hidden rounded-xl border border-input-border bg-input",
    );
    // schedule 已随模板合法化退出必填校验；标红通道由「执行截止」字段继承（deadlineError 全局 destructive 描边）。
    expect(editViewSource).toContain("deadlineError");
    expect(editViewSource).toContain("outline-destructive/40");
    expect(editViewSource).toContain('"border-input-border"');
    expect(editViewSource).toContain("hover:border-input-border-hover");
    expect(editViewSource).toContain("focus-within:border-input-border-focused");
  });
});
