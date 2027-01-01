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

const description = (spell, reason, faulty, ...lines) => ({
  spell,
  field: 'description',
  faulty,
  text: lines.join('\n'),
  reason,
});

const typo = (spell, faulty, text) => ({
  spell,
  field: 'description',
  faulty,
  text,
  reason: 'a joined or split word, or a typo',
});

const traitTypo = (traitIndex, faulty, text) => ({
  traitIndex,
  field: 'description',
  faulty,
  text,
  reason: 'a joined or split word, or a typo',
});

// A spell or traitIndex entry replaces what `faulty` matches in that field. A species entry adds
// a species trait the source has only once per Draconic Ancestor; `like` names one of those, for
// its place.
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
  description(
    'augury',
    'the Weal row of the Omens table is missing',
    /Omens Omen\s+For Results That Will Be \.\.\. Woe\s+Bad\s+Weal and woe\s+Good and bad\s+Indifference\s+Neither good nor bad /,
    '',
    'Omens',
    'Omen | For Results That Will Be ...',
    'Weal | Good',
    'Woe | Bad',
    'Weal and woe | Good and bad',
    'Indifference | Neither good nor bad',
    '  ',
  ),
  description(
    'confusion',
    'rows 1 and 7-8 of the table are missing',
    / 1d10 Behavior for the Turn 2-6\s+The target doesn't move or take actions\. 9-10\s+The target chooses its behavior\./,
    '',
    '1d10 | Behavior for the Turn',
    "1 | The target doesn't take an action, and it uses all its movement to move. Roll 1d4 for the direction: 1, north; 2, east; 3, south; or 4, west.",
    "2-6 | The target doesn't move or take actions.",
    "7-8 | The target doesn't move, and it takes the Attack action to make one melee attack against a random creature within reach. If none are within reach, the target takes no action.",
    '9-10 | The target chooses its behavior.',
  ),
  description(
    'control-water',
    'it holds the end of control-weather and its Precipitation table',
    / conditions to take effect\.[\s\S]*?(?=\n {2}Redirect Flow\.)/,
    '',
  ),
  description(
    'control-water',
    'it holds the Temperature and Wind tables of control-weather',
    /\. Temperature Stage \| Condition[\s\S]*? {4}square and 25 feet deep\./,
    ' square and 25 feet deep.',
  ),
  description(
    'control-weather',
    'the description breaks off, and its tables are in control-water',
    /for the new$/,
    'for the new conditions to take effect. Once they do so, you can change the conditions again. When the spell ends, the weather gradually returns to normal.',
    '  When you change the weather conditions, find a current condition on the following tables and change its stage by one, up or down. When changing the wind, you can change its direction.',
    'Precipitation Stage | Condition',
    '1 | Clear',
    '2 | Light clouds',
    '3 | Overcast or ground fog',
    '4 | Rain, hail, or snow',
    '5 | Torrential rain, driving hail, or blizzard',
    'Temperature Stage | Condition',
    '1 | Heat wave',
    '2 | Hot',
    '3 | Warm',
    '4 | Cool',
    '5 | Cold',
    '6 | Freezing',
    'Wind Stage | Condition',
    '1 | Calm',
    '2 | Moderate wind',
    '3 | Strong wind',
    '4 | Gale',
    '5 | Storm',
  ),
  description(
    'creation',
    'two rows of the Materials table are missing',
    / Materials Material\s+Duration Stone or crystal\s+12 hours Gems\s+10 minutes\s+Adamantine or mithral\s+1 minute\s*$/,
    '',
    'Materials Material | Duration',
    'Vegetable matter | 24 hours',
    'Stone or crystal | 12 hours',
    'Precious metals | 1 hour',
    'Gems | 10 minutes',
    'Adamantine or mithral | 1 minute',
  ),
  description(
    'divine-word',
    'the 31-40 row of the table is missing',
    /for 1 hour\.\n(?=41-50 \|)/,
    'for 1 hour.',
    '31-40 | The target has the Blinded and Deafened conditions for 10 minutes.',
    '',
  ),
  description(
    'divine-word',
    'the title and the column line of the table are one line',
    /Divine Word Effects \| Hit Points Effect/,
    'Divine Word Effects',
    'Hit Points | Effect',
  ),
  description(
    'prismatic-spray',
    'rows 1, 3, 5 and 7 of the table are missing',
    / Prismatic Rays 1d8 Ray 2\s+Orange\.[\s\S]*rerolling any 8\./,
    '',
    'Prismatic Rays 1d8 | Ray',
    '1 | Red. Failed Save: 12d6 Fire damage. Successful Save: Half as much damage.',
    '2 | Orange. Failed Save: 12d6 Acid damage. Successful Save: Half as much damage.',
    '3 | Yellow. Failed Save: 12d6 Lightning damage. Successful Save: Half as much damage.',
    '4 | Green. Failed Save: 12d6 Poison damage. Successful Save: Half as much damage.',
    '5 | Blue. Failed Save: 12d6 Cold damage. Successful Save: Half as much damage.',
    "6 | Indigo. Failed Save: The target has the Restrained condition and makes a Constitution saving throw at the end of each of its turns. If it successfully saves three times, the condition ends. If it fails three times, it has the Petrified condition until it is freed by an effect like the Greater Restoration spell. The successes and failures needn't be consecutive; keep track of both until the target collects three of a kind.",
    "7 | Violet. Failed Save: The target has the Blinded condition and makes a Wisdom saving throw at the start of your next turn. On a successful save, the condition ends. On a failed save, the condition ends, and the creature teleports to another plane of existence (GM's choice).",
    '8 | Special. The target is struck by two rays. Roll twice, rerolling any 8.',
  ),
  description(
    'prismatic-wall',
    'rows 1, 3, 5 and 7 of the table are missing',
    / Prismatic Layers Order\s+Effects 2\s+Orange\.[\s\S]*Daylight spell\./,
    '',
    'Prismatic Layers Order | Effects',
    "1 | Red. Failed Save: 12d6 Fire damage. Successful Save: Half as much damage. Additional Effects: Nonmagical ranged attacks can't pass through this layer, which is destroyed if it takes at least 25 Cold damage.",
    "2 | Orange. Failed Save: 12d6 Acid damage. Successful Save: Half as much damage. Additional Effects: Magical ranged attacks can't pass through this layer, which is destroyed by a strong wind (such as the one created by Gust of Wind).",
    '3 | Yellow. Failed Save: 12d6 Lightning damage. Successful Save: Half as much damage. Additional Effects: The layer is destroyed if it takes at least 60 Force damage.',
    '4 | Green. Failed Save: 12d6 Poison damage. Successful Save: Half as much damage. Additional Effects: A Passwall spell, or another spell of equal or greater level that can open a portal on a solid surface, destroys this layer.',
    '5 | Blue. Failed Save: 12d6 Cold damage. Successful Save: Half as much damage. Additional Effects: The layer is destroyed if it takes at least 25 Fire damage.',
    "6 | Indigo. Failed Save: The target has the Restrained condition and makes a Constitution saving throw at the end of each of its turns. If it successfully saves three times, the condition ends. If it fails three times, it has the Petrified condition until it is freed by an effect like the Greater Restoration spell. The successes and failures needn't be consecutive; keep track of both until the target collects three of a kind. Additional Effects: Spells can't be cast through this layer, which is destroyed by Bright Light shed by the Daylight spell.",
    "7 | Violet. Failed Save: The target has the Blinded condition and makes a Wisdom saving throw at the start of your next turn. On a successful save, the condition ends. On a failed save, the condition ends, and the creature teleports to another plane of existence (GM's choice). Additional Effects: This layer is destroyed by Dispel Magic.",
  ),
  description(
    'reincarnate',
    'two columns of the table are run together',
    / 1d10 Species 1d10 Species 1 Roll again\.[\s\S]*?Tiefling {4}/,
    '',
    '1d10 | Species',
    '1 | Roll again.',
    '2 | Dragonborn',
    '3 | Dwarf',
    '4 | Elf',
    '5 | Gnome',
    '6 | Goliath',
    '7 | Halfling',
    '8 | Human',
    '9 | Orc',
    '10 | Tiefling',
  ),
  description(
    'scrying',
    'four rows of the two save modifier tables are missing',
    / Your Knowledge of the Target Is \.\.\.\s+Save Modifier Firsthand \(met the target\)\s+\+0 You Have the Target's \.\.\.\s+Save Modifier Garment or other possession\s+-4/,
    '',
    'Your Knowledge of the Target Is ... | Save Modifier',
    'Secondhand (heard of the target) | +5',
    'Firsthand (met the target) | +0',
    'Extensive (know the target well) | -5',
    "You Have the Target's ... | Save Modifier",
    'Picture or other likeness | -2',
    'Garment or other possession | -4',
    'Body part, lock of hair, or bit of nail | -10',
  ),
  description(
    'teleport',
    'the table is one run of text, its empty cells lost',
    / Teleportation {2}Outcome Familiarity[\s\S]*?51-00 -\n {3}(?=Familiarity\.)/,
    '',
    'Teleportation Outcome',
    'Familiarity | Mishap | Similar Area | Off Target | On Target',
    'Permanent circle | - | - | - | 01-00',
    'Linked object | - | - | - | 01-00',
    'Very familiar | 01-05 | 06-13 | 14-24 | 25-00',
    'Seen casually | 01-33 | 34-43 | 44-53 | 54-00',
    'Viewed once or described | 01-43 | 44-53 | 54-73 | 74-00',
    'False destination | 01-50 | 51-00 | - | -',
    '  ',
  ),
  typo('animate-dead', /"Monsters\." for the stat blocks/, '"Monsters" for the stat blocks'),
  typo('control-water', /enters the whirl- pool/, 'enters the whirlpool'),
  typo(
    'disguise-self',
    /yourself-including your clothing, armor, weapons, and other belongings on your personlook/,
    'yourself—including your clothing, armor, weapons, and other belongings on your person—look',
  ),
  typo('find-steed', /type-Celestial, Fey, or Fiendwhich/, 'type—Celestial, Fey, or Fiend—which'),
  typo('flame-strike', /40-foothigh/, '40-foot-high'),
  typo(
    'raise-dead',
    /its survivalits head, for instance-the spell/,
    'its survival—its head, for instance—the spell',
  ),
  typo('reincarnate', /re- calls/, 'recalls'),
  traitTypo('fiendish-legacy', /your spell-casting ability/, 'your spellcasting ability'),
  traitTypo('giant-ancestry', /benefits-a supernatural/, 'benefits—a supernatural'),
  traitTypo('giant-ancestry', /\n- Storm's Thunder/, "\nStorm's Thunder"),
  {
    species: 'dragonborn',
    trait: 'Breath Weapon',
    like: 'draconic-breath-weapon-acid',
    reason: 'the source has it only per Draconic Ancestor',
    text: [
      'When you take the Attack action on your turn, you can replace one of your attacks with an exhalation of magical energy in either a 15-foot Cone or a 30-foot Line that is 5 feet wide (choose the shape each time). Each creature in that area must make a Dexterity saving throw (DC 8 plus your Constitution modifier and Proficiency Bonus). On a failed save, a creature takes 1d10 damage of the type determined by your Draconic Ancestry trait. On a successful save, a creature takes half as much damage. This damage increases by 1d10 when you reach character levels 5 (2d10), 11 (3d10), and 17 (4d10).',
      'You can use this Breath Weapon a number of times equal to your Proficiency Bonus, and you regain all expended uses when you finish a Long Rest.',
    ].join('\n'),
  },
  {
    species: 'dragonborn',
    trait: 'Damage Resistance',
    like: 'draconic-damage-resistance-acid',
    reason: 'the source has it only per Draconic Ancestor',
    text: 'You have Resistance to the damage type determined by your Draconic Ancestry trait.',
  },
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

// `key` is the property of a fix that names its record: 'spell' or 'traitIndex'.
function applyHandFixes(record, fixes, key) {
  return fixes
    .filter((f) => f[key] === record.index)
    .reduce((fixed, f) => {
      const value = asText(fixed[f.field]);
      if (!f.faulty.test(value)) throw noLongerNeeded(`${f[key]} ${f.field}`, f.reason);
      return { ...fixed, [f.field]: value.replace(f.faulty, () => f.text) };
    }, record);
}

// Applies the fixes of one key to their records, and stops at one whose record is gone.
function fixRecords(source, fixes, key) {
  const known = new Set(source.map((r) => r.index));
  const lost = fixes.find((f) => f[key] && !known.has(f[key]));
  if (lost) throw noLongerNeeded(`${lost[key]} ${lost.field}`, lost.reason);
  return source.map((r) => applyHandFixes(r, fixes, key));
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
  return fixRecords(source, fixes, 'spell').map((s) => splitUpgrade(splitDuration(splitRange(s))));
}

// 'When you reach character level 5, ...' and 'Starting at character level 5, ...'
const minLevel = (text) =>
  Number(/^(?:When you reach|Starting at) character level (\d+)/.exec(text)?.[1] ?? 1);

// The rows of SpeciesTrait. A species has the traits it lists, and those naming it that no
// subspecies lists: those of a subspecies are part of its SpeciesOption row.
export function speciesTraits(source, fixes = HAND_FIXES) {
  const { species, subspecies } = source;
  const traits = fixRecords(source.traits, fixes, 'traitIndex');
  const listed = new Map(species.map((s) => [s.index, new Set(s.traits.map((t) => t.index))]));
  const ofOptions = new Set(subspecies.flatMap((o) => o.traits.map((t) => t.index)));
  const has = (slug, trait) => listed.get(slug).has(trait) || !ofOptions.has(trait);
  const rows = traits.flatMap((t, i) =>
    (t.species ?? [])
      .filter((s) => has(s.index, t.index))
      .map((s) => ({
        species: s.index,
        name: t.name,
        description: asText(t.description),
        minLevel: minLevel(asText(t.description)),
        sortOrder: i + 1,
      })),
  );
  const added = fixes
    .filter((f) => f.species)
    .map((f) => {
      const like = traits.findIndex((t) => t.index === f.like);
      const there = rows.some((r) => r.species === f.species && r.name === f.trait);
      if (like < 0 || there) throw noLongerNeeded(`${f.species} ${f.trait}`, f.reason);
      return {
        species: f.species,
        name: f.trait,
        description: f.text,
        minLevel: minLevel(f.text),
        sortOrder: like + 1,
      };
    });
  return [...rows, ...added];
}
