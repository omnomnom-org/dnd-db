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

// The SRD prints 'Concentration, up to 1 minute'; the source says that with two fields.
function splitDuration(spell) {
  const parts = /^Concentration,? (up to .+)$/i.exec(spell.duration);
  return parts ? { ...spell, duration: parts[1], concentration: true } : spell;
}

const asText = (value) => (Array.isArray(value) ? value.join('\n') : (value ?? ''));

// What a higher spell slot or character level adds has a field of its own.
function splitUpgrade(spell) {
  const whole = asText(spell.description);
  const heading = /(?:Using a Higher-Level Spell Slot|Cantrip Upgrade)\.\s*/.exec(whole);
  if (!heading) return spell;
  if (spell.higher_level?.length) {
    throw new Error(`${spell.index}: upgrade text in the description and in higher_level`);
  }
  return {
    ...spell,
    description: whole.slice(0, heading.index).trimEnd(),
    higher_level: whole.slice(heading.index + heading[0].length).trim(),
  };
}

export function repairSpells(source) {
  return source.map((s) => splitUpgrade(splitDuration(splitRange(s))));
}
