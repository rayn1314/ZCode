import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { CoordinationRejectedMember, RoundtableSessionOption } from "./contract.js";

function resolveRejectedReason(
  rejected: CoordinationRejectedMember,
  formatMessage: (descriptor: { id: string }) => string,
): string {
  const key = `roundtable.rejected.${rejected.code}`;
  const translated = formatMessage({ id: key });
  return translated === key ? rejected.reason : translated;
}

export function RejectedMembersList({
  rejected,
  tasks,
}: {
  rejected: readonly CoordinationRejectedMember[];
  tasks: readonly RoundtableSessionOption[];
}) {
  const { intl } = useZCodeIntl();
  const titleByTaskId = new Map(tasks.map((task) => [task.taskId, task.title]));
  return (
    <ul className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {rejected.map((item) => (
        <li key={`${item.sessionId}:${item.code}`} className="flex min-w-0 flex-wrap gap-x-1.5">
          <span
            className="max-w-full truncate font-medium text-foreground"
            title={titleByTaskId.get(item.sessionId) ?? item.sessionId}
          >
            {titleByTaskId.get(item.sessionId) ?? item.sessionId}
          </span>
          <span>{resolveRejectedReason(item, intl.formatMessage)}</span>
        </li>
      ))}
    </ul>
  );
}
