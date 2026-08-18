/** Join conditional CSS-module class names without a browser-side dependency. */
export function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ')
}
