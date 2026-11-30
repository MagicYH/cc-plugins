// 发出去的正文只允许 CLI 自己加 @：去掉正文里所有 <at ...>...</at> 标签，保留其中的文字。

export function stripAt(text) {
  return String(text)
    .replace(/<at\b[^>]*>([\s\S]*?)<\/at>/gi, '$1')
    .replace(/<\/?at\b[^>]*>/gi, '');
}
