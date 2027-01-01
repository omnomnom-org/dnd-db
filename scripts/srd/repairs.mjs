// What the source delivers wrong, put right before build-srd-seed.mjs writes it, so the seed
// is never edited by hand. The rules read the source's own text and do nothing once it is right.

// 'Touch Component: V, S' is a range and its components, which the source left in one field.
function splitRange(spell) {
  if (!spell.range.includes('Component')) return spell;
  const parts = /^(.+?) Components?: ([VSM](?:, [VSM])*)$/.exec(spell.range);
  if (!parts || spell.components.length) {
    throw new Error(`${spell.index}: cannot split the range '${spell.range}'`);
  }
  return { ...spell, range: parts[1], components: parts[2].split(', ') };
}

export function repairSpells(source) {
  return source.map((s) => splitRange(s));
}
