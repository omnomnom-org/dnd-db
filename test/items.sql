-- Invented items for tools/check-upgrade.mjs. Some carry the name of an SRD magic item, so that the backfill (seed/07) finds
-- them; every other text is made up. No row of the live Item table is ever copied here.
INSERT INTO Item (itemID, itemName, itemDescription) VALUES
  (1, 'Bag of Holding', 'made-up text 1'), (2, 'Berserker Axe', 'made-up text 2'), (3, 'Wand of Web', 'made-up text 3'),
  (4, 'Ammunition', 'made-up text 4'), (5, 'Dwarven Thrower', 'made-up text 5'),
  (9002, 'Home Blade', 'made-up text 6'), (9003, NULL, NULL);
-- @backfill: seed/07 is run by hand here, in one of the two passes, as it was on the live database.
INSERT INTO Item (itemID, itemName, itemDescription) VALUES (9001, 'bag of holding', 'a second one of that name');
INSERT INTO Source (sourceAbbrev, sourceName) VALUES ('HB', 'Homebrew');
-- Values of their own in columns the backfill fills.
UPDATE Item SET itemSlug = NULL, itemHeader = 'my header', itemBaseRequirement = 'mine', itemRequiresAttunement = 0,
  rarityID = (SELECT rarityID FROM Rarity WHERE rarityName = 'Legendary'),
  categoryID = (SELECT min(categoryID) FROM ItemCategory),
  sourceID = (SELECT sourceID FROM Source WHERE sourceAbbrev = 'HB')
  WHERE itemID = 2;
UPDATE Item SET itemHeader = 'edited', rarityID = (SELECT max(rarityID) FROM Rarity) WHERE itemID = 3;
UPDATE Item SET itemSlug = 'my-own-slug' WHERE itemID = 9002;
UPDATE Item SET itemName = 'Renamed Bag' WHERE itemID = 1;
INSERT INTO Item (itemID, itemName) VALUES (9004, 'Bag of Holding');
INSERT INTO ItemVariant (itemID, variantName, rarityID, variantCost, sortOrder)
  VALUES (9002, '+4', (SELECT max(rarityID) FROM Rarity), 99999, 4);
UPDATE ItemVariant SET variantCost = 500 WHERE variantName = '+1';
INSERT INTO ItemAttunementReq (itemID, classID) VALUES (9002, (SELECT classID FROM Class WHERE classSlug = 'bard'));
INSERT INTO ItemSpell (itemID, spellID) VALUES (9002, (SELECT spellID FROM Spell WHERE spellSlug = 'fireball'));
INSERT INTO MagicItemTable (magicTableID, rarityID) VALUES ('A', (SELECT min(rarityID) FROM Rarity));
INSERT INTO MagicItemTableEntry VALUES
  ('A', 10, 9002, (SELECT itemVariantID FROM ItemVariant WHERE variantName = '+4'));
