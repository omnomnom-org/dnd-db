// The source's monsters, then those of extra-monsters.json, so the source's keep their
// order. Stops once the source has one of the extras, which is then no longer needed.
export function mergeMonsters(source, extras) {
  for (const extra of extras) {
    if (source.some((m) => m.index === extra.index)) {
      throw new Error(`The source now has ${extra.index}; remove it from extra-monsters.json`);
    }
  }
  return [...source, ...extras];
}
