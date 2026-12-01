/**
 * 只同步创建页自动填入的默认标题。
 *
 * 默认标题曾只在表单初始化时读取 locale，切换语言后其它文案已更新，输入框却保留旧语言。
 * 用户输入、模板草稿和已保存任务标题都是业务数据，不能因切换界面语言而被覆盖。
 */
export function resolveLocalizedAutomationCreateTitle({
  currentTitle,
  hasInitialDraft,
  isEditing,
  nextDefaultTitle,
  previousDefaultTitle,
  titleTouched,
}: {
  currentTitle: string;
  hasInitialDraft: boolean;
  isEditing: boolean;
  nextDefaultTitle: string;
  previousDefaultTitle: string;
  titleTouched: boolean;
}): string {
  if (isEditing || hasInitialDraft || titleTouched || currentTitle !== previousDefaultTitle) {
    return currentTitle;
  }
  return nextDefaultTitle;
}

/**
 * 新建页的初始标题：模板草稿 > 会话预填标题 > 界面默认值。
 *
 * 模板草稿与会话标题都是业务数据，只有最后一级的界面默认值属于可随 locale 漂移的文案
 * （漂移由 resolveLocalizedAutomationCreateTitle 负责）。
 */
export function resolveAutomationCreateInitialTitle({
  draftTitle,
  initialTitle,
  defaultTitle,
}: {
  draftTitle?: string | null;
  initialTitle?: string | null;
  defaultTitle: string;
}): string {
  return draftTitle || initialTitle || defaultTitle;
}
