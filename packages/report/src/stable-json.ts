function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        normalized[key] = normalize(child);
      }
    }
    return normalized;
  }
  return value;
}

/**
 * Deterministic JSON with lexicographically sorted object keys. Arrays keep
 * their semantic order (files, symbols, edges, gaps are pre-sorted by the
 * builder).
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(normalize(value), null, 2);
}
