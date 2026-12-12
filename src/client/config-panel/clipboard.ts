export function copyTextToClipboard(text: string): Promise<void> {
  const copyWithExecCommand = (): boolean => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand('copy');
    } finally {
      document.body.removeChild(textarea);
    }
  };
  if (
    typeof navigator !== 'undefined'
    && navigator.clipboard
    && typeof navigator.clipboard.writeText === 'function'
  ) {
    return navigator.clipboard.writeText(text).catch(() => {
      if (!copyWithExecCommand()) throw new Error('浏览器拒绝访问剪贴板');
    });
  }
  return Promise.resolve().then(() => {
    if (!copyWithExecCommand()) throw new Error('浏览器不支持复制剪贴板');
  });
}
