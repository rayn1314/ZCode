import { useCallback } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useAlertDialogStore } from "@/store/alertDialogStore.js";

export function AlertDialogHost() {
  const { intl } = useZCodeIntl();
  const pendingRequest = useAlertDialogStore((state) => state.pendingRequest);
  const settleAlert = useAlertDialogStore((state) => state.settleAlert);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        settleAlert(false);
      }
    },
    [settleAlert],
  );

  return (
    <AlertDialog open={Boolean(pendingRequest)} onOpenChange={handleOpenChange}>
      <AlertDialogContent className="gap-5">
        <AlertDialogHeader className="gap-2">
          <AlertDialogTitle>{pendingRequest?.title}</AlertDialogTitle>
          {pendingRequest?.description ? (
            <AlertDialogDescription>{pendingRequest.description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-2 sm:justify-end">
          {/* 取消必须是可见按钮：写入类确认（模型设置、重新登录）靠 Esc 反悔不可发现。 */}
          <AlertDialogCancel size="lg" className="mt-0 h-9 sm:min-w-24">
            {pendingRequest?.cancelLabel ?? intl.formatMessage({ id: "common.cancel" })}
          </AlertDialogCancel>
          {/* 有取消按钮后 Radix 默认把焦点给取消，回车不再等于确认，原来按钮上的 ⏎ 提示会误导。 */}
          <AlertDialogAction
            onClick={() => settleAlert(true)}
            size="lg"
            className={cn("h-9 sm:min-w-32")}
          >
            {pendingRequest?.actionLabel ?? intl.formatMessage({ id: "common.confirm" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
