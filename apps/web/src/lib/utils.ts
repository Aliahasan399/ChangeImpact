/** Minimal class-name joiner (shadcn-style cn without extra deps). */
export function cn(...parts: Array<string | false | undefined>): string {
  return parts.filter((part) => part !== false && part !== undefined && part.length > 0).join(" ");
}
