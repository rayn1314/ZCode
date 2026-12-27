import { Checkbox } from "@/components/ui/checkbox.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { RoundtableSessionOption } from "./contract.js";

export function RoundtableSessionPicker({
  options,
  selectedIds,
  onToggle,
  emptyTextId = "roundtable.picker.empty",
}: {
  options: readonly RoundtableSessionOption[];
  selectedIds: ReadonlySet<string>;
  onToggle: (taskId: string) => void;
  emptyTextId?: string;
}) {
  const { intl } = useZCodeIntl();
  if (options.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: emptyTextId })}
      </p>
    );
  }
  return (
    <div
      role="group"
      aria-label={intl.formatMessage({ id: "roundtable.picker.label" })}
      className="flex max-h-56 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border bg-surface p-1"
    >
      {options.map((option) => {
        const checked = selectedIds.has(option.taskId);
        return (
          <button
            key={option.taskId}
            type="button"
            role="checkbox"
            aria-checked={checked}
            onClick={() => onToggle(option.taskId)}
            className={cn(
              "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused",
              checked ? "bg-selected text-foreground" : "hover:bg-hover",
            )}
          >
            <Checkbox
              checked={checked}
              tabIndex={-1}
              aria-hidden="true"
              className="pointer-events-none"
            />
            <span className="min-w-0 flex-1 truncate" title={option.title}>
              {option.title || option.taskId}
            </span>
          </button>
        );
      })}
    </div>
  );
}
