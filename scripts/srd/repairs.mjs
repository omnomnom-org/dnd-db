// What the source delivers wrong, put right before build-srd-seed.mjs writes it, so the seed
// is never edited by hand.
//
// The rules read the source's own text and do nothing once it is right. HAND_FIXES holds
// everything typed in by hand, from the SRD 5.2.1 (CC-BY-4.0). Each entry stops the build once
// the source no longer needs it.

const material = (spell, faulty, text) => ({
  spell,
  field: 'material',
  faulty,
  text,
  reason: 'stray comma or parenthesis',
});

// A spell entry replaces what `faulty` matches in that field.
const HAND_FIXES = [
  material('arcane-lock', /^\(/, ''),
  material('arcane-sword', /^\(/, ''),
  material('augury', /^\(/, ''),
  material('circle-of-death', /black, pearl/, 'black pearl'),
  material('continual-flame', /which, the/, 'which the'),
  material('create-undead', /stone, for each/, 'stone for each'),
  material('divination', /which the, spell/, 'which the spell'),
  material('forcecage', /GP,,/, 'GP,'),
  material('imprisonment', /worth, /, 'worth '),
  material('magic-jar', /worth, /, 'worth '),
  material('nondetection', /worth, /, 'worth '),
  material('plane-shift', /250\+, GP/, '250+ GP'),
  material('project-image', /worth, /, 'worth '),
  material('protection-from-evil-and-good', /25\+, GP/, '25+ GP'),
  material('raise-dead', /which, the/, 'which the'),
  material('scrying', /such as, a/, 'such as a'),
  material('sequester', /GP,,/, 'GP,'),
  material('simulacrum', /GP,,/, 'GP,'),
  material('summon-dragon', /of a, dragon/, 'of a dragon'),
  material('teleportation-circle', /which the, spell/, 'which the spell'),
  material('true-resurrection', /GP,,/, 'GP,'),
  material('true-seeing', /25\+, GP/, '25+ GP'),
];

// 'Touch Component: V, S' is a range and its components, which the source left in one field.
function splitRange(spell) {
  if (!spell.range.includes('Component')) return spell;
  const parts = /^(.+?) Components?: ([VSM](?:, [VSM])*)$/.exec(spell.range);
  if (!parts || spell.components.length) {
    throw new Error(`${spell.index}: cannot split the range '${spell.range}'`);
  }
  return { ...spell, range: parts[1], components: parts[2].split(', ') };
}

const noLongerNeeded = (what, reason) =>
  new Error(
    `The source no longer needs the hand fix for ${what} (${reason}); remove it from HAND_FIXES`,
  );

function applyHandFixes(spell, fixes) {
  return fixes
    .filter((f) => f.spell === spell.index)
    .reduce((fixed, f) => {
      const value = asText(fixed[f.field]);
      if (!f.faulty.test(value)) throw noLongerNeeded(`${f.spell} ${f.field}`, f.reason);
      return { ...fixed, [f.field]: value.replace(f.faulty, () => f.text) };
    }, spell);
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

export function repairSpells(source, fixes = HAND_FIXES) {
  const known = new Set(source.map((s) => s.index));
  const lost = fixes.find((f) => f.spell && !known.has(f.spell));
  if (lost) throw noLongerNeeded(`${lost.spell} ${lost.field}`, lost.reason);
  return source.map((s) => splitUpgrade(splitDuration(splitRange(applyHandFixes(s, fixes)))));
}
