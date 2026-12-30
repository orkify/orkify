/** Cut a string to `max` characters without leaving half a surrogate pair at the end. */
export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

/** Like `truncate`, but keeps the end. */
export function truncateStart(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(-max).replace(/^[\uDC00-\uDFFF]/, '');
}
