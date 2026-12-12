export async function loadLazy(): Promise<unknown> {
  return import("./lazy.js");
}
