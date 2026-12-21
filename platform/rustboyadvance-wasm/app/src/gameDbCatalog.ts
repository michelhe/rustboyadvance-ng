// Curated offline GBA GameDB catalog (verified 4-char ROM header codes & libretro-thumbnails boxart names).
// Tuple format: [gameCode, title, year, genre, players, description, libretroName]

export type GameDbCatalogRow = readonly [
  gameCode: string,
  title: string,
  year: number,
  genre: string,
  players: string,
  description: string,
  libretroName: string,
];

export const GAME_DB_CATALOG_ROWS: readonly GameDbCatalogRow[] = [
  [
    "A2CE",
    "Castlevania: Aria of Sorrow",
    2003,
    "Action-Adventure",
    "1",
    "Critically acclaimed Metroidvania set in 2035 where Soma Cruz absorbs Tactical Souls from every enemy.",
    "Castlevania - Aria of Sorrow (USA)"
  ],
  [
    "A2GE",
    "GT Advance 3: Pro Concept Racing",
    2003,
    "Racing",
    "1–2",
    "Refined handheld racing sim with 97 licensed cars, drift trials, and deep part tuning.",
    "GT Advance 3 - Pro Concept Racing (USA)"
  ],
  [
    "A2HJ",
    "Hajime no Ippo: The Fighting!",
    2002,
    "Sports",
    "1–2",
    "Treasure-developed boxing game with responsive dodge-and-counter mechanics and fierce anime bouts.",
    "Hajime no Ippo - The Fighting! (Japan)"
  ],
  [
    "A2NE",
    "Sonic Advance 2",
    2003,
    "Platformer",
    "1–4",
    "Blistering high-speed Sonic platformer introducing Boost mode, Trick actions, and Cream the Rabbit.",
    "Sonic Advance 2 (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "A2QE",
    "Monster Rancher Advance 2",
    2002,
    "Simulation RPG",
    "1–2",
    "Deepened monster-breeding simulation with coaches, expeditions, and expanded tournament ranks.",
    "Monster Rancher Advance 2 (USA)"
  ],
  [
    "A2SE",
    "Spyro 2: Season of Flame",
    2002,
    "Platformer",
    "1",
    "Improved isometric Spyro sequel adding ice breath, Agent 9 stages, and clearer platforming.",
    "Spyro 2 - Season of Flame (USA)"
  ],
  [
    "A2UJ",
    "Mother 1+2",
    2003,
    "RPG",
    "1",
    "Japanese compilation bringing EarthBound Beginnings and EarthBound together on Game Boy Advance.",
    "Mother 1+2 (Japan)"
  ],
  [
    "A3AE",
    "Yoshi's Island: Super Mario Advance 3",
    2002,
    "Platformer",
    "1–4",
    "Hand-drawn platforming classic starring Yoshi protecting Baby Mario, with six bonus secret stages.",
    "Super Mario Advance 3 - Yoshi's Island (USA)"
  ],
  [
    "A3GJ",
    "Gyakuten Saiban 2 (Justice for All)",
    2002,
    "Visual Novel",
    "1",
    "Second courtroom drama introducing Magatama Psyche-Locks and prosecutor Franziska von Karma.",
    "Gyakuten Saiban 2 (Japan)"
  ],
  [
    "A3JJ",
    "Gyakuten Saiban 3 (Trials and Tribulations)",
    2004,
    "Visual Novel",
    "1",
    "Celebrated trilogy climax weaving together Phoenix Wright and Mia Fey's interconnected cases.",
    "Gyakuten Saiban 3 (Japan)"
  ],
  [
    "A3PE",
    "SEGA Smash Pack",
    2002,
    "Compilation",
    "1",
    "Three Genesis favorites bundled for GBA: Ecco the Dolphin, Golden Axe, and Sonic Spinball.",
    "SEGA Smash Pack (USA)"
  ],
  [
    "A3UJ",
    "Mother 3",
    2006,
    "RPG",
    "1",
    "Acclaimed Japan-exclusive RPG sequel to EarthBound featuring rhythm-combo battles and a poignant story.",
    "Mother 3 (Japan)"
  ],
  [
    "A3VE",
    "Sonic Pinball Party",
    2003,
    "Pinball",
    "1–4",
    "Vibrant Sega pinball collection featuring Sonic, NiGHTS, and Samba de Amigo themed tables.",
    "Sonic Pinball Party (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "A3XE",
    "Mega Man Battle Network 3: Blue Version",
    2003,
    "Action RPG",
    "1–2",
    "Fan-favorite NetNavi RPG introducing the Navi Customizer grid and challenging post-game Undernet.",
    "Mega Man - Battle Network 3 - Blue Version (USA)"
  ],
  [
    "A4NE",
    "Harvest Moon: Friends of Mineral Town",
    2003,
    "Simulation RPG",
    "1",
    "Beloved farming and life simulation where you restore a homestead, raise livestock, and befriend townsfolk.",
    "Harvest Moon - Friends of Mineral Town (USA)"
  ],
  [
    "A5CE",
    "SimCity 2000",
    2003,
    "Simulation",
    "1",
    "Full-featured portable city-building simulation with zoning, utilities, disasters, and scenarios.",
    "SimCity 2000 (USA)"
  ],
  [
    "A5NE",
    "Donkey Kong Country",
    2003,
    "Platformer",
    "1–2",
    "GBA port of Rare's jungle platformer with added minigames, time attack mode, and scrapbook photos.",
    "Donkey Kong Country (USA)"
  ],
  [
    "A62E",
    "Mega Man Zero 2",
    2003,
    "Action Platformer",
    "1",
    "Refined action sequel introducing Form changes, the Chain Rod, and unlockable EX Skills.",
    "Mega Man Zero 2 (USA)"
  ],
  [
    "A6BE",
    "Mega Man Battle Network 3: White Version",
    2003,
    "Action RPG",
    "1–2",
    "Companion edition of Battle Network 3 featuring Ground Style, MistMan, and exclusive Giga Chips.",
    "Mega Man - Battle Network 3 - White Version (USA)"
  ],
  [
    "A6ME",
    "Mega Man & Bass",
    2003,
    "Action Platformer",
    "1",
    "Classic-series platformer letting you tackle Robot Masters as either Mega Man or double-jumping Bass.",
    "Mega Man _ Bass (USA)"
  ],
  [
    "A6OE",
    "Onimusha Tactics",
    2003,
    "Tactical RPG",
    "1",
    "Samurai-themed grid strategy RPG where defeated Genma yield souls to upgrade weapons and armor.",
    "Onimusha Tactics (USA)"
  ],
  [
    "A7AE",
    "Naruto: Ninja Council",
    2006,
    "Action Platformer",
    "1",
    "Fast-paced ninja platformer letting you dash through early Naruto story stages as Naruto or Sasuke.",
    "Naruto - Ninja Council (USA)"
  ],
  [
    "A7KE",
    "Kirby: Nightmare in Dream Land",
    2002,
    "Platformer",
    "1–4",
    "Colorful remake of Kirby's Adventure with 4-player co-op, Meta Knightmare mode, and copy abilities.",
    "Kirby - Nightmare in Dream Land (USA)"
  ],
  [
    "A88E",
    "Mario & Luigi: Superstar Saga",
    2003,
    "RPG",
    "1",
    "Witty turn-based RPG with timed Bros. Attacks as Mario and Luigi journey through the Beanbean Kingdom.",
    "Mario _ Luigi - Superstar Saga (USA)"
  ],
  [
    "A8BE",
    "Medabots: Metabee",
    2003,
    "RPG",
    "1–2",
    "Customizable robot-battling RPG letting you mix head, arm, leg parts, and Medals for 3v3 Robattles.",
    "Medabots - Metabee (USA)"
  ],
  [
    "A9BE",
    "Medabots: Rokusho",
    2003,
    "RPG",
    "1–2",
    "Companion Medabots RPG starring melee-focused KWG unit Rokusho with exclusive robot parts.",
    "Medabots - Rokusho (USA)"
  ],
  [
    "A9DE",
    "Doom II",
    2002,
    "First-Person Shooter",
    "1–4",
    "Full 32-level handheld port of Doom II running smoothly on GBA with Super Shotgun and multiplayer.",
    "Doom II (USA)"
  ],
  [
    "A9QJ",
    "Kururin Paradise",
    2002,
    "Puzzle Action",
    "1–4",
    "Japan-only sequel adding magic minigames, spin-boost control, and tighter labyrinth challenges.",
    "Kururin Paradise (Japan)"
  ],
  [
    "AA2E",
    "Super Mario World: Super Mario Advance 2",
    2002,
    "Platformer",
    "1–4",
    "Portable port of the acclaimed SNES platformer with playable Luigi and Dragon Coin challenges.",
    "Super Mario Advance 2 - Super Mario World (USA, Australia)"
  ],
  [
    "AAME",
    "Castlevania: Circle of the Moon",
    2001,
    "Action-Adventure",
    "1",
    "GBA launch Metroidvania introducing the Dual Set-Up card magic system inside Dracula's castle.",
    "Castlevania - Circle of the Moon (USA)"
  ],
  [
    "AAVE",
    "Atari Anniversary Advance",
    2002,
    "Compilation",
    "1–2",
    "Six foundational Atari arcade hits: Asteroids, Battlezone, Centipede, Missile Command, Super Breakout, Tempest.",
    "Atari Anniversary Advance (USA)"
  ],
  [
    "AAWE",
    "Contra Advance: The Alien Wars EX",
    2002,
    "Run and Gun",
    "1–2",
    "Hard-hitting handheld adaptation of Contra III mixing classic stages with Hard Corps boss encounters.",
    "Contra Advance - The Alien Wars EX (USA)"
  ],
  [
    "AB2E",
    "Breath of Fire II",
    2002,
    "RPG",
    "1–2",
    "Story-driven sequel featuring shaman fusions, customizable township building, and turn-based combat.",
    "Breath of Fire II (USA)"
  ],
  [
    "AB4E",
    "Summon Night: Swordcraft Story",
    2006,
    "Action RPG",
    "1–2",
    "Charming weapon-forging RPG with tournament duels and real-time side-view combat.",
    "Summon Night - Swordcraft Story (USA)"
  ],
  [
    "ABFE",
    "Breath of Fire",
    2001,
    "RPG",
    "1–2",
    "Classic dragon-transformation RPG updated for GBA with item trading and a dash button.",
    "Breath of Fire (USA)"
  ],
  [
    "ABJE",
    "Broken Sword: The Shadow of the Templars",
    2002,
    "Adventure",
    "1",
    "Classic globe-trotting point-and-click mystery adapted cleanly for handheld play.",
    "Broken Sword - The Shadow of the Templars (USA) (En,Fr,De,Es,It)"
  ],
  [
    "ABME",
    "Super Bust-A-Move",
    2001,
    "Puzzle",
    "1–2",
    "Addictive bubble-aiming arcade puzzler featuring versus duels and hundreds of puzzle boards.",
    "Super Bust-A-Move (USA) (En,Fr,Es)"
  ],
  [
    "ABNE",
    "NBA Jam 2002",
    2002,
    "Sports",
    "1–2",
    "Over-the-top 2-on-2 arcade basketball complete with flaming dunks and classic Jam energy.",
    "NBA Jam 2002 (USA, Europe)"
  ],
  [
    "ABPE",
    "Baseball Advance",
    2002,
    "Sports",
    "1–2",
    "Crisp arcade-sim MLB baseball game praised for smooth batting timing and clean GBA presentation.",
    "Baseball Advance (USA)"
  ],
  [
    "ABSE",
    "Bomberman Tournament",
    2001,
    "Action-Adventure",
    "1–4",
    "Zelda-style single-player Bomberman RPG adventure paired with classic four-player link battle.",
    "Bomberman Tournament (USA, Europe)"
  ],
  [
    "AC5E",
    "DemiKids: Dark Version",
    2003,
    "RPG",
    "1–2",
    "Companion monster-collecting RPG with an alternate protagonist, storyline, and exclusive demons.",
    "DemiKids - Dark Version (USA)"
  ],
  [
    "AC7E",
    "CT Special Forces",
    2003,
    "Run and Gun",
    "1–2",
    "Tactical side-scrolling action shooter mixing Metal Slug firefights with sniper and parachute missions.",
    "CT Special Forces (USA) (En,Fr,De,Es,It,Nl)"
  ],
  [
    "AC8E",
    "Crash Bandicoot 2: N-Tranced",
    2003,
    "Platformer",
    "1–4",
    "Refined handheld Crash sequel adding playable Crunch, Coco stages, and wakeboarding levels.",
    "Crash Bandicoot 2 - N-Tranced (USA)"
  ],
  [
    "ACAE",
    "GT Advance: Championship Racing",
    2001,
    "Racing",
    "1–2",
    "GBA launch tuning racer featuring 45 licensed Japanese sports cars and crisp drift physics.",
    "GT Advance - Championship Racing (USA, Europe)"
  ],
  [
    "ACBE",
    "Car Battler Joe",
    2003,
    "Action RPG",
    "1–4",
    "Quirky post-apocalyptic vehicular combat RPG blending custom car building with Mode-7 arena battles.",
    "Car Battler Joe (USA)"
  ],
  [
    "ACGE",
    "Columns Crown",
    2002,
    "Puzzle",
    "1–2",
    "Gem-matching Sega arcade puzzler with versus attack items and Flash survival challenges.",
    "Columns Crown (USA)"
  ],
  [
    "ACHE",
    "Castlevania: Harmony of Dissonance",
    2002,
    "Action-Adventure",
    "1",
    "Gothic castle exploration starring Juste Belmont with spell-fusion subweapons and dual-castle traversal.",
    "Castlevania - Harmony of Dissonance (USA)"
  ],
  [
    "ACQE",
    "Crash Bandicoot: The Huge Adventure",
    2002,
    "Platformer",
    "1",
    "Side-scrolling Vicarious Visions take on Crash Bandicoot with classic crate-smashing and time relics.",
    "Crash Bandicoot - The Huge Adventure (USA)"
  ],
  [
    "ACRE",
    "ChuChu Rocket!",
    2001,
    "Puzzle",
    "1–4",
    "Frantic arrow-placing mouse-rescue puzzler featuring over 2,500 user-created puzzles and 4P link play.",
    "ChuChu Rocket! (USA) (En,Ja,Fr,De,Es)"
  ],
  [
    "AD5J",
    "Mr. Driller A",
    2002,
    "Puzzle Action",
    "1–4",
    "Feature-rich Japan-only Mr. Driller adding a Pacteria pet-raising mode and RPG-style quests.",
    "Mr. Driller A - Fushigi na Pacteria (Japan)"
  ],
  [
    "AD9E",
    "Duke Nukem Advance",
    2002,
    "First-Person Shooter",
    "1–4",
    "Original GBA-built first-person shooter with smooth 3D visuals, punchy weapons, and link multiplayer.",
    "Duke Nukem Advance (USA)"
  ],
  [
    "ADBE",
    "Denki Blocks!",
    2002,
    "Puzzle",
    "1–2",
    "Clever sliding-block brainteaser where matching colored gum blocks stick together on contact.",
    "Denki Blocks! (USA) (En,Es)"
  ],
  [
    "ADFE",
    "Super Dodge Ball Advance",
    2001,
    "Sports",
    "1–2",
    "GBA launch arcade dodgeball game bursting with super throws, colorful teams, and crisp sprite animation.",
    "Super Dodge Ball Advance (USA)"
  ],
  [
    "ADME",
    "Doom",
    2001,
    "First-Person Shooter",
    "1–4",
    "Portable conversion of id Software's landmark 3D shooter complete with four-player link deathmatch.",
    "Doom (USA, Europe)"
  ],
  [
    "ADQE",
    "Dokapon: Monster Hunter",
    2001,
    "RPG",
    "1–2",
    "Lighthearted dungeon-crawling RPG with rock-paper-scissors combat and monster collecting.",
    "Dokapon - Monster Hunter (USA)"
  ],
  [
    "AE2E",
    "Mega Man Battle Network 2",
    2002,
    "Action RPG",
    "1–4",
    "Refined NetBattling sequel introducing Style Changes, Program Advances, and deeper cyberworld quests.",
    "Mega Man - Battle Network 2 (USA)"
  ],
  [
    "AE7E",
    "Fire Emblem",
    2003,
    "Tactical RPG",
    "1–4",
    "First Western Fire Emblem release following Lyn, Eliwood, and Hector through high-stakes tactical battles.",
    "Fire Emblem (USA, Australia)"
  ],
  [
    "AEEE",
    "Ballistic: Ecks vs. Sever",
    2002,
    "First-Person Shooter",
    "1–4",
    "Impressive technical GBA FPS featuring dual agent campaigns and fast 3D corridor gunplay.",
    "Ballistic - Ecks vs. Sever (USA)"
  ],
  [
    "AEXE",
    "The King of Fighters EX2: Howling Blood",
    2003,
    "Fighting",
    "1–2",
    "Snappy 3-on-3 SNK handheld fighter with Striker assists, original characters, and deep combos.",
    "King of Fighters EX 2, The - Howling Blood (USA)"
  ],
  [
    "AF5E",
    "Shining Force: Resurrection of the Dark Dragon",
    2004,
    "Tactical RPG",
    "1",
    "Enhanced GBA remake of the Genesis tactical RPG adding new characters, card mechanics, and story scenes.",
    "Shining Force - Resurrection of the Dark Dragon (USA)"
  ],
  [
    "AFEJ",
    "Fire Emblem: The Binding Blade",
    2002,
    "Tactical RPG",
    "1–4",
    "Japan-only tactical RPG starring Roy leading the Lycian League across Elibe (Fuuin no Tsurugi).",
    "Fire Emblem - Fuuin no Tsurugi (Japan)"
  ],
  [
    "AFFE",
    "Final Fight One",
    2001,
    "Beat 'em Up",
    "1–2",
    "Enhanced portable conversion of Capcom's Metro City brawler adding Street Fighter Alpha characters.",
    "Final Fight One (USA)"
  ],
  [
    "AFXE",
    "Final Fantasy Tactics Advance",
    2003,
    "Tactical RPG",
    "1–2",
    "Deep isometric job-system tactical RPG set in Ivalice with clan missions, judges, and hundreds of quests.",
    "Final Fantasy Tactics Advance (USA)"
  ],
  [
    "AFZE",
    "F-Zero: Maximum Velocity",
    2001,
    "Racing",
    "1–4",
    "High-speed GBA launch racer demanding razor-sharp boost timing and drifting across futuristic circuits.",
    "F-Zero - Maximum Velocity (USA, Europe)"
  ],
  [
    "AG5E",
    "Super Ghouls'n Ghosts",
    2002,
    "Action Platformer",
    "1",
    "Demanding arcade-style platformer adding an Arranged Mode with remixed classic Capcom stages.",
    "Super Ghouls'n Ghosts (USA, Europe)"
  ],
  [
    "AGAE",
    "Gradius Galaxies",
    2001,
    "Shoot 'em Up",
    "1",
    "Side-scrolling space shooter featuring the classic Vic Viper power-up bar and original GBA stages.",
    "Gradius Galaxies (USA)"
  ],
  [
    "AGDE",
    "Lufia: The Ruins of Lore",
    2003,
    "RPG",
    "1–2",
    "Turn-based RPG featuring Ancient Cave roguelike runs, monster taming, and customizable job classes.",
    "Lufia - The Ruins of Lore (USA)"
  ],
  [
    "AGFE",
    "Golden Sun: The Lost Age",
    2003,
    "RPG",
    "1–2",
    "Direct RPG sequel expanding Weyard with open-sea exploration, transfer saves, and intricate dungeons.",
    "Golden Sun - The Lost Age (USA, Europe)"
  ],
  [
    "AGLJ",
    "Tomato Adventure",
    2002,
    "RPG",
    "1",
    "Quirky AlphaDream RPG featuring minigame-powered Gimmick attacks in a colorful toy-filled kingdom.",
    "Tomato Adventure (Japan)"
  ],
  [
    "AGSE",
    "Golden Sun",
    2001,
    "RPG",
    "1–2",
    "Camelot's landmark GBA RPG featuring Psynergy puzzles, collectible Djinn, and sweeping summon animations.",
    "Golden Sun (USA, Europe)"
  ],
  [
    "AGXE",
    "Guilty Gear X: Advance Edition",
    2002,
    "Fighting",
    "1–2",
    "Fast anime-styled weapon fighter packing Tag Match, 3-on-3, and stylish special moves onto GBA.",
    "Guilty Gear X - Advance Edition (USA)"
  ],
  [
    "AH3E",
    "Hamtaro: Ham-Ham Heartbreak",
    2003,
    "Adventure",
    "1",
    "Charming Pax Softnica adventure starring Hamtaro learning Ham-Chat words to reunite sweethearts.",
    "Hamtaro - Ham-Ham Heartbreak (USA)"
  ],
  [
    "AHUE",
    "Shining Soul",
    2003,
    "Action RPG",
    "1–4",
    "Loot-driven cooperative dungeon crawler supporting up to four players via link cable.",
    "Shining Soul (USA)"
  ],
  [
    "AI2E",
    "Iridion II",
    2003,
    "Shoot 'em Up",
    "1",
    "Acclaimed isometric space shoot 'em up from Shin'en with upgradeable weapons and arcade scoring.",
    "Iridion II (USA)"
  ],
  [
    "AI3E",
    "Iridion 3D",
    2001,
    "Shoot 'em Up",
    "1",
    "Technical showcase GBA launch rail-shooter featuring smooth pseudo-3D tunnels and synth soundtrack.",
    "Iridion 3D (USA, Europe)"
  ],
  [
    "AKCE",
    "Konami Collector's Series: Arcade Advanced",
    2002,
    "Compilation",
    "1–2",
    "Six arcade classics including Frogger, Scramble, Time Pilot, Gyruss, Rush'n Attack, and Yie Ar Kung-Fu.",
    "Konami Collector's Series - Arcade Advanced (USA)"
  ],
  [
    "AKGE",
    "Mech Platoon",
    2002,
    "Real-Time Strategy",
    "1–4",
    "Rare handheld real-time strategy game where you build bases and customize modular combat mechs.",
    "Mech Platoon (USA)"
  ],
  [
    "AKLE",
    "Klonoa: Empire of Dreams",
    2001,
    "Puzzle Platformer",
    "1",
    "Charming 2D puzzle-platformer where Klonoa grabs and tosses enemies to clear breezy stages.",
    "Klonoa - Empire of Dreams (USA)"
  ],
  [
    "AKRP",
    "Kuru Kuru Kururin",
    2001,
    "Puzzle Action",
    "1–4",
    "Skill-based maze navigator guiding a constantly spinning Helirin stick through narrow obstacle courses.",
    "Kurukuru Kururin (Europe)"
  ],
  [
    "AKWE",
    "Konami Krazy Racers",
    2001,
    "Racing",
    "1–4",
    "GBA launch kart racer starring Konami mascots from Castlevania, Metal Gear, Goemon, and Gradius.",
    "Konami Krazy Racers (USA)"
  ],
  [
    "AL4E",
    "DemiKids: Light Version",
    2003,
    "RPG",
    "1–2",
    "Shin Megami Tensei spin-off featuring demon recruitment, fusion mechanics, and turn-based battles.",
    "DemiKids - Light Version (USA)"
  ],
  [
    "ALDE",
    "Lady Sia",
    2001,
    "Action Platformer",
    "1",
    "Lush hand-animated fantasy platformer featuring sword combos, magic rings, and Sasquatch transformations.",
    "Lady Sia (USA) (En,Fr,De,Es,It,Nl)"
  ],
  [
    "ALFE",
    "Dragon Ball Z: The Legacy of Goku II",
    2003,
    "Action RPG",
    "1",
    "Greatly expanded action RPG covering the Android and Cell sagas with five playable Z Fighters.",
    "Dragon Ball Z - The Legacy of Goku II (USA)"
  ],
  [
    "ALGE",
    "Dragon Ball Z: The Legacy of Goku",
    2002,
    "Action RPG",
    "1",
    "Top-down action RPG following Goku from the Saiyan invasion through the battle on Planet Namek.",
    "Dragon Ball Z - The Legacy of Goku (USA)"
  ],
  [
    "ALNE",
    "Lunar Legend",
    2002,
    "RPG",
    "1",
    "Portable retelling of Lunar: The Silver Star featuring bright sprite art and turn-based adventures.",
    "Lunar Legend (USA)"
  ],
  [
    "ALPE",
    "The Lord of the Rings: The Two Towers",
    2002,
    "Action RPG",
    "1–2",
    "Diablo-style isometric hack-and-slash RPG following five playable heroes across Middle-earth.",
    "Lord of the Rings, The - The Two Towers (USA, Europe) (En,Fr,De,Es,It,Nl)"
  ],
  [
    "ALTE",
    "Lilo & Stitch",
    2002,
    "Run and Gun",
    "1",
    "Surprisingly tough Metal Slug-inspired run-and-gun action game starring Stitch and Lilo.",
    "Lilo _ Stitch (USA)"
  ],
  [
    "ALUE",
    "Super Monkey Ball Jr.",
    2002,
    "Action",
    "1–4",
    "Impressive software-3D tilting maze platformer bringing Monkey Ball stages and bowling to GBA.",
    "Super Monkey Ball Jr. (USA)"
  ],
  [
    "AMAE",
    "Super Mario Advance",
    2001,
    "Platformer",
    "1–4",
    "Enhanced GBA edition of Super Mario Bros. 2 featuring voice clips, giant enemies, and Mario Bros. multiplayer.",
    "Super Mario Advance (USA, Europe)"
  ],
  [
    "AMFE",
    "Monster Rancher Advance",
    2001,
    "Simulation RPG",
    "1–2",
    "Raise, train, and battle unique monsters generated from custom text passwords.",
    "Monster Rancher Advance (USA)"
  ],
  [
    "AMHE",
    "Bomberman Max 2: Blue Advance",
    2002,
    "Action",
    "1–2",
    "Stage-based Bomberman adventure starring Bomberman with collectible Charabom companions.",
    "Bomberman Max 2 - Blue Advance (USA)"
  ],
  [
    "AMKE",
    "Mario Kart: Super Circuit",
    2001,
    "Racing",
    "1–4",
    "Handheld kart racer featuring 20 new tracks plus all 20 classic courses from Super Mario Kart.",
    "Mario Kart - Super Circuit (USA)"
  ],
  [
    "AMTE",
    "Metroid Fusion",
    2002,
    "Action-Adventure",
    "1",
    "Atmospheric side-scrolling sci-fi adventure starring Samus Aran aboard the infected BSL research station.",
    "Metroid Fusion (USA)"
  ],
  [
    "AMVJ",
    "Magical Vacation",
    2001,
    "RPG",
    "1–5",
    "Lush sprite-art fantasy RPG from Brownie Brown about magic students on a seaside trip gone awry.",
    "Magical Vacation (Japan)"
  ],
  [
    "AMYE",
    "Bomberman Max 2: Red Advance",
    2002,
    "Action",
    "1–2",
    "Companion Bomberman Max 2 edition starring Max with alternate stages and Charaboms.",
    "Bomberman Max 2 - Red Advance (USA)"
  ],
  [
    "AN6E",
    "Klonoa 2: Dream Champ Tournament",
    2005,
    "Puzzle Platformer",
    "1",
    "Polished puzzle-platforming sequel featuring hoverboard races, clever puzzles, and tight bosses.",
    "Klonoa 2 - Dream Champ Tournament (USA)"
  ],
  [
    "AN8E",
    "Tales of Phantasia",
    2006,
    "Action RPG",
    "1",
    "Time-traveling RPG featuring the Linear Motion Battle System and real-time side-scrolling encounters.",
    "Tales of Phantasia (USA, Australia)"
  ],
  [
    "ANME",
    "Namco Museum",
    2001,
    "Compilation",
    "1",
    "Five golden-age arcade classics: Ms. Pac-Man, Galaga, Galaxian, Dig Dug, and Pole Position.",
    "Namco Museum (USA)"
  ],
  [
    "ANXE",
    "Ninja Five-O",
    2003,
    "Action Platformer",
    "1",
    "Cult-classic ninja action platformer combining grappling-hook traversal with tight hostage-rescue stages.",
    "Ninja Five-O (USA)"
  ],
  [
    "AO4E",
    "Tom Clancy's Splinter Cell",
    2003,
    "Stealth Action",
    "1",
    "Atmospheric 2D stealth infiltration thriller translating Sam Fisher's shadow-hiding gadgets to GBA.",
    "Tom Clancy's Splinter Cell (USA) (En,Fr,Es)"
  ],
  [
    "AOGE",
    "Super Robot Taisen: Original Generation",
    2006,
    "Tactical RPG",
    "1",
    "Mecha tactical RPG showcasing Banpresto's original pilots, animated attacks, and dual campaigns.",
    "Super Robot Taisen - Original Generation (USA)"
  ],
  [
    "AONE",
    "Bubble Bobble: Old & New",
    2003,
    "Platformer",
    "1–2",
    "Includes both the arcade classic and an updated 100-stage remix with cooperative link play.",
    "Bubble Bobble - Old _ New (USA)"
  ],
  [
    "AORJ",
    "Oriental Blue: Ao no Tengai",
    2003,
    "RPG",
    "1",
    "Open-ended East Asian fantasy RPG offering multiple branching storylines and free-form exploration.",
    "Oriental Blue - Ao no Tengai (Japan)"
  ],
  [
    "AOWE",
    "Spyro: Attack of the Rhynocs",
    2003,
    "Action-Adventure",
    "1–2",
    "Quest-focused isometric Spyro adventure featuring interconnected worlds and RPG-style inventory items.",
    "Spyro - Attack of the Rhynocs (USA)"
  ],
  [
    "APCE",
    "Pac-Man Collection",
    2001,
    "Compilation",
    "1",
    "Four-game arcade bundle featuring Pac-Man, Pac-Mania, Pac-Attack, and the superb Pac-Man Arrangement.",
    "Pac-Man Collection (USA)"
  ],
  [
    "APDE",
    "The Pinball of the Dead",
    2002,
    "Pinball",
    "1",
    "Arcade pinball spin-off of The House of the Dead with zombie targets and boss tables.",
    "Pinball of the Dead, The (USA)"
  ],
  [
    "APKE",
    "Pocky & Rocky with Becky",
    2002,
    "Shoot 'em Up",
    "1",
    "Charming top-down folklore action shooter starring shrine maiden Pocky, tanuki Rocky, and Becky.",
    "Pocky _ Rocky with Becky (USA)"
  ],
  [
    "APYE",
    "Puyo Pop",
    2002,
    "Puzzle",
    "1–4",
    "Classic chain-combo falling-blob puzzler with single-cart four-player link battles.",
    "Puyo Pop (USA) (En,Ja)"
  ],
  [
    "AQWE",
    "Game & Watch Gallery 4",
    2002,
    "Compilation",
    "1–2",
    "Collection of classic and modernized LCD handheld games including Fire, Boxing, and Donkey Kong 3.",
    "Game _ Watch Gallery 4 (USA)"
  ],
  [
    "AREE",
    "Mega Man Battle Network",
    2001,
    "Action RPG",
    "1–2",
    "Debut tactical-action RPG blending real-time 3x6 grid dodging with customizable Battle Chip folders.",
    "Mega Man - Battle Network (USA)"
  ],
  [
    "ARJJ",
    "Custom Robo GX",
    2002,
    "Action RPG",
    "1–2",
    "2D arena robot battler featuring customizable robo parts, weapons, and tournament storylines.",
    "Custom Robo GX (Japan)"
  ],
  [
    "ARPE",
    "Robopon 2: Ring Version",
    2002,
    "RPG",
    "1–2",
    "Time-traveling monster-battling RPG focused on assembling and sparking robotic companions.",
    "Robopon 2 - Ring Version (USA)"
  ],
  [
    "ARYE",
    "Rayman Advance",
    2001,
    "Platformer",
    "1",
    "Vibrant 2D platformer bringing the original hand-drawn Rayman adventure to Game Boy Advance.",
    "Rayman Advance (USA) (En,Fr,De,Es,It)"
  ],
  [
    "ASBJ",
    "Gyakuten Saiban (Phoenix Wright)",
    2001,
    "Visual Novel",
    "1",
    "Original Japanese GBA debut of Phoenix Wright: Ace Attorney's courtroom mystery investigations.",
    "Gyakuten Saiban (Japan)"
  ],
  [
    "ASEE",
    "Spider-Man: Mysterio's Menace",
    2001,
    "Action Platformer",
    "1",
    "Web-swinging side-scrolling action adventure pitting Spider-Man against classic Sinister Six foes.",
    "Spider-Man - Mysterio's Menace (USA, Europe)"
  ],
  [
    "ASHJ",
    "Play Novel: Silent Hill",
    2001,
    "Visual Novel",
    "1",
    "Interactive horror visual novel retelling the original Silent Hill from Harry and Cybil's perspectives.",
    "Play Novel - Silent Hill (Japan)"
  ],
  [
    "ASIE",
    "The Sims: Bustin' Out",
    2003,
    "Simulation",
    "1–2",
    "Story-driven handheld Sims adventure packed with jobs, eccentric neighbors, and quirky minigames.",
    "Sims, The - Bustin' Out (USA, Europe) (En,Fr,De,Es,It,Nl)"
  ],
  [
    "ASOE",
    "Sonic Advance",
    2002,
    "Platformer",
    "1–4",
    "Dimps' 2D Sonic revival on GBA with four playable characters and a Tiny Chao Garden.",
    "Sonic Advance (USA) (En,Ja)"
  ],
  [
    "ASTJ",
    "Densetsu no Stafy",
    2002,
    "Platformer",
    "1",
    "Charming aquatic platformer introducing Nintendo's star-shaped prince Starfy on his first adventure.",
    "Densetsu no Stafy (Japan)"
  ],
  [
    "ASYE",
    "Spyro: Season of Ice",
    2001,
    "Platformer",
    "1",
    "Isometric dragon adventure where Spyro rescues frozen fairies across colorful realms.",
    "Spyro - Season of Ice (USA)"
  ],
  [
    "AT3E",
    "Tony Hawk's Pro Skater 3",
    2002,
    "Sports",
    "1–4",
    "Expanded handheld skating sequel adding reverts, multiplayer trick attacks, and iconic parks.",
    "Tony Hawk's Pro Skater 3 (USA, Europe)"
  ],
  [
    "AT6E",
    "Tony Hawk's Pro Skater 4",
    2002,
    "Sports",
    "1–4",
    "Open-goal skateboarding tour introducing spine transfers and larger isometric skate levels.",
    "Tony Hawk's Pro Skater 4 (USA, Europe)"
  ],
  [
    "ATHE",
    "Tony Hawk's Pro Skater 2",
    2001,
    "Sports",
    "1",
    "Acclaimed isometric GBA skateboarding classic translating Pro Skater tricks with remarkable fluidity.",
    "Tony Hawk's Pro Skater 2 (USA, Europe)"
  ],
  [
    "ATKE",
    "Tekken Advance",
    2001,
    "Fighting",
    "1–2",
    "Fluid sprite-scaled handheld adaptation of Tekken 3 featuring tag battles and nine classic fighters.",
    "Tekken Advance (USA)"
  ],
  [
    "ATOE",
    "Tactics Ogre: The Knight of Lodis",
    2002,
    "Tactical RPG",
    "1–2",
    "Richly plotted isometric tactical RPG with emblems, branching endings, and customizable class builds.",
    "Tactics Ogre - The Knight of Lodis (USA)"
  ],
  [
    "ATTE",
    "Tiny Toon Adventures: Scary Dreams",
    2002,
    "Beat 'em Up",
    "1",
    "Rare Treasure-developed cartoon brawler packed with creative combat physics and colorful bosses.",
    "Tiny Toon Adventures - Scary Dreams (USA)"
  ],
  [
    "ATWE",
    "Tetris Worlds",
    2001,
    "Puzzle",
    "1–4",
    "Classic falling-tetromino puzzler featuring six rule variations and four-player link competition.",
    "Tetris Worlds (USA)"
  ],
  [
    "AU2E",
    "Shining Soul II",
    2004,
    "Action RPG",
    "1–4",
    "Expanded action-RPG sequel with eight character classes, arena colosseum, and improved loot hunting.",
    "Shining Soul II (USA)"
  ],
  [
    "AVFJ",
    "Densetsu no Stafy 2",
    2003,
    "Platformer",
    "1",
    "Expanded underwater platforming sequel introducing new vehicles, outfits, and spin attacks.",
    "Densetsu no Stafy 2 (Japan)"
  ],
  [
    "AVRE",
    "V-Rally 3",
    2002,
    "Racing",
    "1",
    "Remarkable full-3D polygon rally racer pushing the GBA hardware with cockpit and chase views.",
    "V-Rally 3 (USA) (En,Fr,Es)"
  ],
  [
    "AVSE",
    "Sword of Mana",
    2003,
    "Action RPG",
    "1",
    "Lush remake of Final Fantasy Adventure featuring dual protagonists, real-time weapons, and spirit magic.",
    "Sword of Mana (USA, Australia)"
  ],
  [
    "AVTE",
    "Virtua Tennis",
    2002,
    "Sports",
    "1–4",
    "Snappy portable adaptation of Sega's arcade tennis classic with World Tour training drills.",
    "Virtua Tennis (USA)"
  ],
  [
    "AW2E",
    "Advance Wars 2: Black Hole Rising",
    2003,
    "Turn-Based Strategy",
    "1–4",
    "Expanded tactical sequel introducing Neotanks, Super CO Powers, and a multi-nation campaign.",
    "Advance Wars 2 - Black Hole Rising (USA)"
  ],
  [
    "AW4E",
    "Mortal Kombat: Tournament Edition",
    2003,
    "Fighting",
    "1–2",
    "Expanded Deadly Alliance edition adding new fighters, Tag Team mode, and link cable play.",
    "Mortal Kombat - Tournament Edition (USA) (En,Fr,De,Es,It)"
  ],
  [
    "AWAE",
    "Wario Land 4",
    2001,
    "Platformer",
    "1",
    "Expressive treasure-hunting platformer where Wario escapes collapsing pyramid stages against the clock.",
    "Wario Land 4 (USA, Europe)"
  ],
  [
    "AWOE",
    "Wolfenstein 3D",
    2002,
    "First-Person Shooter",
    "1",
    "Complete six-episode handheld port of the pioneering castle-escape first-person shooter.",
    "Wolfenstein 3D (USA, Europe)"
  ],
  [
    "AWRE",
    "Advance Wars",
    2001,
    "Turn-Based Strategy",
    "1–4",
    "Celebrated turn-based tactical war game featuring distinct Commanding Officers, terrain tactics, and map editor.",
    "Advance Wars (USA)"
  ],
  [
    "AWUE",
    "Sabre Wulf",
    2004,
    "Puzzle Platformer",
    "1",
    "Clever Rare platformer where you summon quirky creatures to reach treasure and sprint back before the Wulf.",
    "Sabre Wulf (USA)"
  ],
  [
    "AWVE",
    "X2: Wolverine's Revenge",
    2003,
    "Action",
    "1",
    "Stealth-and-slash side-scroller starring Wolverine with healing factor management and claw combos.",
    "X2 - Wolverine's Revenge (USA, Europe)"
  ],
  [
    "AWYE",
    "Worms World Party",
    2002,
    "Turn-Based Strategy",
    "1–4",
    "Comedic artillery strategy game with destructible 2D terrain and outrageous cartoon weaponry.",
    "Worms - World Party (USA) (En,Fr,De,Es,It)"
  ],
  [
    "AX4E",
    "Super Mario Advance 4: Super Mario Bros. 3",
    2003,
    "Platformer",
    "1–4",
    "Enhanced edition of Super Mario Bros. 3 with All-Stars visuals and e-Reader bonus course support.",
    "Super Mario Advance 4 - Super Mario Bros. 3 (USA)"
  ],
  [
    "AXDE",
    "Mortal Kombat: Deadly Alliance",
    2002,
    "Fighting",
    "1–2",
    "Portable fighter featuring multiple martial arts stances, weapon styles, and Krypt unlockables.",
    "Mortal Kombat - Deadly Alliance (USA) (En,Fr,De,Es,It)"
  ],
  [
    "AXPE",
    "Pokémon Sapphire Version",
    2003,
    "RPG",
    "1–4",
    "Hoenn region RPG adventure featuring Kyogre, Team Aqua, Secret Bases, and weather-driven battles.",
    "Pokemon - Sapphire Version (USA, Europe)"
  ],
  [
    "AXRE",
    "Super Street Fighter II Turbo Revival",
    2001,
    "Fighting",
    "1–2",
    "Crisp GBA edition of Super Turbo featuring remixed stages, Akuma, and responsive 2D combat.",
    "Super Street Fighter II Turbo - Revival (USA)"
  ],
  [
    "AXVE",
    "Pokémon Ruby Version",
    2003,
    "RPG",
    "1–4",
    "Third-generation Hoenn RPG introducing double battles, abilities, contests, and Team Magma.",
    "Pokemon - Ruby Version (USA, Europe)"
  ],
  [
    "AXYE",
    "SSX Tricky",
    2002,
    "Sports",
    "1–2",
    "Isometric arcade snowboarding packed with Uber Tricks, shortcuts, and high-flying mountain runs.",
    "SSX Tricky (USA, Europe) (En,Fr,De)"
  ],
  [
    "AY5E",
    "Yu-Gi-Oh! The Eternal Duelist Soul",
    2002,
    "Card Strategy",
    "1–2",
    "Pure turn-based Yu-Gi-Oh! card battler featuring over 800 cards and classic Duel Monsters rivals.",
    "Yu-Gi-Oh! - The Eternal Duelist Soul (USA)"
  ],
  [
    "AY7E",
    "Yu-Gi-Oh! The Sacred Cards",
    2003,
    "RPG",
    "1–2",
    "Story-driven Battle City RPG using streamlined elemental card rules and overworld exploration.",
    "Yu-Gi-Oh! - The Sacred Cards (USA)"
  ],
  [
    "AYCE",
    "Phantasy Star Collection",
    2002,
    "RPG",
    "1",
    "Retro RPG compilation bundling Phantasy Star I, II, and III on a single portable cartridge.",
    "Phantasy Star Collection (USA)"
  ],
  [
    "AYDE",
    "Yu-Gi-Oh! Dungeon Dice Monsters",
    2003,
    "Board Strategy",
    "1–2",
    "Tactical tabletop dice-unfolding monster battle game inspired by Duke Devlin's tabletop arena.",
    "Yu-Gi-Oh! - Dungeon Dice Monsters (USA) (En,Es)"
  ],
  [
    "AYKE",
    "Karnaaj Rally",
    2003,
    "Racing",
    "1–4",
    "Cult-favorite top-down combat rally racer packed with tight drifting, weapons, and career upgrades.",
    "Karnaaj Rally (USA, Europe)"
  ],
  [
    "AYPE",
    "SEGA Arcade Gallery",
    2003,
    "Compilation",
    "1–2",
    "Four Sega arcade staples on one cart: OutRun, Space Harrier, After Burner, and Super Hang-On.",
    "SEGA Arcade Gallery (USA)"
  ],
  [
    "AYWE",
    "Yu-Gi-Oh! Worldwide Edition: Stairway to the Destined Duel",
    2003,
    "Card Strategy",
    "1–2",
    "Battle City card dueling RPG with over 1,000 cards, tournaments, and customizable decks.",
    "Yu-Gi-Oh! - Worldwide Edition - Stairway to the Destined Duel (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "AYZE",
    "Rayman 3",
    2003,
    "Platformer",
    "1–4",
    "Lush multi-scroll 2D action platformer inspired by Rayman 2 with Mode-7 racing stages.",
    "Rayman 3 (USA) (En,Fr,Es)"
  ],
  [
    "AZ8E",
    "Super Puzzle Fighter II",
    2003,
    "Puzzle",
    "1–2",
    "Addictive color-crushing arcade head-to-head puzzler starring chibi Capcom fighters.",
    "Super Puzzle Fighter II (USA)"
  ],
  [
    "AZCE",
    "Mega Man Zero",
    2002,
    "Action Platformer",
    "1",
    "Fast, demanding Inti Creates action platformer starring Zero with Z-Saber combos and Cyber-Elves.",
    "Mega Man Zero (USA, Europe)"
  ],
  [
    "AZEE",
    "Zone of the Enders: The Fist of Mars",
    2002,
    "Tactical RPG",
    "1",
    "Story-rich mecha strategy RPG blending grid-based tactics with interactive targeting combat.",
    "Zone of the Enders - The Fist of Mars (USA)"
  ],
  [
    "AZJE",
    "Dragon Ball Z: Supersonic Warriors",
    2004,
    "Fighting",
    "1–2",
    "High-flying Arc System Works DBZ fighter featuring team tag battles and what-if story modes.",
    "Dragon Ball Z - Supersonic Warriors (USA)"
  ],
  [
    "AZLE",
    "The Legend of Zelda: A Link to the Past & Four Swords",
    2002,
    "Action-Adventure",
    "1–4",
    "Portable edition of the SNES Zelda classic paired with the cooperative multiplayer Four Swords quest.",
    "Legend of Zelda, The - A Link to the Past _ Four Swords (USA)"
  ],
  [
    "AZUE",
    "Street Fighter Alpha 3",
    2002,
    "Fighting",
    "1–2",
    "Feature-packed handheld port of Capcom's arcade fighter with 37 characters and three ISM styles.",
    "Street Fighter Alpha 3 (USA)"
  ],
  [
    "AZWE",
    "WarioWare, Inc.: Mega Microgame$!",
    2003,
    "Party",
    "1–2",
    "Frenetic collection of over 200 five-second microgames built by Wario and his eccentric Diamond City crew.",
    "WarioWare, Inc. - Mega Microgame$! (USA)"
  ],
  [
    "B24E",
    "Pokémon Mystery Dungeon: Red Rescue Team",
    2006,
    "Roguelike RPG",
    "1",
    "Turn-based dungeon crawler where you play as a Pokémon leading a rescue team through shifting floors.",
    "Pokemon Mystery Dungeon - Red Rescue Team (USA, Australia)"
  ],
  [
    "B2DE",
    "Donkey Kong Country 2",
    2004,
    "Platformer",
    "1–2",
    "Diddy and Dixie Kong sail across Crocodile Isle in this enhanced handheld conversion of the SNES classic.",
    "Donkey Kong Country 2 (USA)"
  ],
  [
    "B2ME",
    "Shaman King: Master of Spirits 2",
    2005,
    "Action-Adventure",
    "1",
    "Expanded spirit-collecting side-scrolling action sequel with deeper combos and boss battles.",
    "Shaman King - Master of Spirits 2 (USA)"
  ],
  [
    "B2RE",
    "Super Robot Taisen: Original Generation 2",
    2006,
    "Tactical RPG",
    "1",
    "Acclaimed strategy sequel expanding twin-unit tactics, mecha customization, and dramatic battle animations.",
    "Super Robot Taisen - Original Generation 2 (USA)"
  ],
  [
    "B2TE",
    "Tony Hawk's Underground 2",
    2004,
    "Sports",
    "1–4",
    "Chaotic world-tour skateboarding game packed with Classic Mode and frantic combo lines.",
    "Tony Hawk's Underground 2 (USA, Europe)"
  ],
  [
    "B3AE",
    "The Lord of the Rings: The Third Age",
    2004,
    "Tactical RPG",
    "1–2",
    "Turn-based strategy war game letting you command Good or Evil forces across Middle-earth battles.",
    "Lord of the Rings, The - The Third Age (USA, Europe) (En,Fr,De,Es,It)"
  ],
  [
    "B3DJ",
    "Densetsu no Stafy 3",
    2004,
    "Platformer",
    "1",
    "Third GBA Starfy adventure adding playable sister Starly and inventive puzzle stages.",
    "Densetsu no Stafy 3 (Japan)"
  ],
  [
    "B3GE",
    "Sigma Star Saga",
    2005,
    "Action RPG",
    "1",
    "WayForward genre hybrid combining top-down sci-fi RPG exploration with side-scrolling shmup battles.",
    "Sigma Star Saga (USA, Europe)"
  ],
  [
    "B3SE",
    "Sonic Advance 3",
    2004,
    "Platformer",
    "1–4",
    "Tag-team Sonic platformer letting you pair any two of five heroes for unique combo abilities.",
    "Sonic Advance 3 (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "B4BE",
    "Mega Man Battle Network 4: Blue Moon",
    2004,
    "Action RPG",
    "1–2",
    "Companion tournament edition featuring Proto Soul, Number Soul, and distinct NetNavi rivals.",
    "Mega Man - Battle Network 4 - Blue Moon (USA)"
  ],
  [
    "B4WE",
    "Mega Man Battle Network 4: Red Sun",
    2004,
    "Action RPG",
    "1–2",
    "Tournament-focused sequel introducing Double Soul transformations and New Game Plus replays.",
    "Mega Man - Battle Network 4 - Red Sun (USA)"
  ],
  [
    "B4ZE",
    "Mega Man Zero 4",
    2005,
    "Action Platformer",
    "1",
    "Dramatic Zero saga finale introducing weather-altering stages and the enemy-snatching Zero Knuckle.",
    "Mega Man Zero 4 (USA)"
  ],
  [
    "B8CE",
    "Kingdom Hearts: Chain of Memories",
    2004,
    "Action RPG",
    "1–2",
    "Bridge between Kingdom Hearts I and II blending real-time combat with strategic card-deck sleights.",
    "Kingdom Hearts - Chain of Memories (USA)"
  ],
  [
    "B8KE",
    "Kirby & The Amazing Mirror",
    2004,
    "Platformer",
    "1–4",
    "Open-ended maze-like Kirby adventure where four Kirbys explore the interconnected Mirror World.",
    "Kirby _ The Amazing Mirror (USA)"
  ],
  [
    "B8ME",
    "Mario Party Advance",
    2005,
    "Party",
    "1",
    "Single-player board adventure packed with quests, collectible Gaddgets, and quick-play minigames.",
    "Mario Party Advance (USA)"
  ],
  [
    "BADE",
    "Aladdin",
    2004,
    "Platformer",
    "1",
    "Enhanced GBA port of Capcom's acrobatic SNES platformer featuring new bonus stages and music.",
    "Aladdin (USA) (En,Fr,De,Es)"
  ],
  [
    "BAJE",
    "Banjo-Pilot",
    2005,
    "Racing",
    "1–4",
    "Rare's aerial Mode-7 kart racer pitting Banjo-Kazooie characters in biplane Grand Prix cups.",
    "Banjo-Pilot (USA)"
  ],
  [
    "BAVE",
    "Activision Anthology",
    2003,
    "Compilation",
    "1–2",
    "Massive retro collection bundling over 50 classic Atari 2600 hits including Pitfall! and River Raid.",
    "Activision Anthology (USA)"
  ],
  [
    "BBKE",
    "DK: King of Swing",
    2005,
    "Action",
    "1–4",
    "Unique peg-climbing action game controlled primarily with the L and R shoulder buttons.",
    "DK - King of Swing (USA)"
  ],
  [
    "BCKE",
    "Star Wars Trilogy: Apprentice of the Force",
    2004,
    "Action Platformer",
    "1–2",
    "Polished 2D action platformer retelling the original trilogy with lightsaber duels and vehicle levels.",
    "Star Wars Trilogy - Apprentice of the Force (USA) (En,Fr,Es)"
  ],
  [
    "BCME",
    "CIMA: The Enemy",
    2003,
    "Action RPG",
    "1",
    "Escort-strategy action RPG from the Lufia developers guiding colonists through subterranean hazards.",
    "CIMA - The Enemy (USA)"
  ],
  [
    "BCNE",
    "Crash Nitro Kart",
    2003,
    "Racing",
    "1–4",
    "Fast Mode-7 kart racer featuring power-sliding boosts, Adventure mode, and battle arenas.",
    "Crash Nitro Kart (USA)"
  ],
  [
    "BDDE",
    "Double Dragon Advance",
    2003,
    "Beat 'em Up",
    "1–2",
    "Definitive expanded remake of the arcade brawler with fluid combos, new weapons, and extra levels.",
    "Double Dragon Advance (USA)"
  ],
  [
    "BDQE",
    "Donkey Kong Country 3",
    2005,
    "Platformer",
    "1–2",
    "Dixie and Kiddy Kong explore the Northern Kremisphere with a newly composed soundtrack and bonus world.",
    "Donkey Kong Country 3 (USA)"
  ],
  [
    "BDTE",
    "River City Ransom EX",
    2004,
    "Beat 'em Up",
    "1",
    "Enhanced portable edition of the RPG-brawler with purchasable techniques, AI allies, and stat building.",
    "River City Ransom EX (USA)"
  ],
  [
    "BDVE",
    "Dragon Ball: Advanced Adventure",
    2006,
    "Action Platformer",
    "1–2",
    "Beloved Dimps action-platformer and tournament fighter retelling young Goku's original adventures.",
    "Dragon Ball - Advanced Adventure (USA)"
  ],
  [
    "BE3E",
    "Star Wars Episode III: Revenge of the Sith",
    2005,
    "Beat 'em Up",
    "1–2",
    "Ubisoft Montreal lightsaber brawler with upgradeable Force powers and dual Anakin/Obi-Wan campaigns.",
    "Star Wars - Episode III - Revenge of the Sith (USA) (En,Fr,Es)"
  ],
  [
    "BE8E",
    "Fire Emblem: The Sacred Stones",
    2005,
    "Tactical RPG",
    "1–4",
    "Branching tactical RPG starring twins Eirika and Ephraim with an explorable world map and split promotions.",
    "Fire Emblem - The Sacred Stones (USA, Australia)"
  ],
  [
    "BEXE",
    "TMNT",
    2007,
    "Beat 'em Up",
    "1",
    "Critically praised arcade-style Turtles brawler from Ubisoft Montreal with smooth juggles and upgrades.",
    "TMNT (USA) (En,Fr,Es)"
  ],
  [
    "BFFE",
    "Final Fantasy I & II: Dawn of Souls",
    2004,
    "RPG",
    "1",
    "Remastered portable editions of the first two Final Fantasy RPGs plus four bonus Soul of Chaos dungeons.",
    "Final Fantasy I _ II - Dawn of Souls (USA)"
  ],
  [
    "BFGE",
    "Harvest Moon: More Friends of Mineral Town",
    2005,
    "Simulation RPG",
    "1",
    "Updated Mineral Town farming sim starring a female protagonist with new events and outfits.",
    "Harvest Moon - More Friends of Mineral Town (USA)"
  ],
  [
    "BFTJ",
    "F-Zero Climax",
    2004,
    "Racing",
    "1–4",
    "Japan-exclusive F-Zero sequel featuring a full track editor and refined high-speed boost mechanics.",
    "F-Zero - Climax (Japan)"
  ],
  [
    "BFZE",
    "F-Zero: GP Legend",
    2004,
    "Racing",
    "1–4",
    "Accessible futuristic racer with Story Mode, Zero Test challenges, and over 30 unlockable machines.",
    "F-Zero - GP Legend (USA)"
  ],
  [
    "BG3E",
    "Dragon Ball Z: Buu's Fury",
    2004,
    "Action RPG",
    "1–2",
    "Polished trilogy finale covering the Majin Buu saga with fusions, equipment loot, and Super Saiyan forms.",
    "Dragon Ball Z - Buu's Fury (USA)"
  ],
  [
    "BGCE",
    "Advance Guardian Heroes",
    2004,
    "Beat 'em Up",
    "1–4",
    "Fast-paced Treasure brawler featuring hyper-mode counters, character leveling, and four-player brawls.",
    "Advance Guardian Heroes (USA)"
  ],
  [
    "BGDE",
    "Baldur's Gate: Dark Alliance",
    2004,
    "Action RPG",
    "1",
    "Impressive isometric hack-and-slash dungeon crawler bringing Forgotten Realms loot hunting to GBA.",
    "Baldur's Gate - Dark Alliance (USA)"
  ],
  [
    "BHGE",
    "Gunstar Super Heroes",
    2005,
    "Run and Gun",
    "1",
    "Explosive Treasure run-and-gun showcase packed with multi-phase bosses, set pieces, and crisp sprites.",
    "Gunstar Super Heroes (USA)"
  ],
  [
    "BHTE",
    "Harry Potter and the Prisoner of Azkaban",
    2004,
    "RPG",
    "1",
    "Turn-based RPG adaptation letting Harry, Ron, and Hermione learn spells and explore Hogwarts.",
    "Harry Potter and the Prisoner of Azkaban (USA, Europe) (En,Fr,De,Es,It,Nl,Da)"
  ],
  [
    "BHVE",
    "Scurge: Hive",
    2006,
    "Action-Adventure",
    "1",
    "Isometric sci-fi action-adventure where bounty hunter Jenosa battles an escalating alien infection.",
    "Scurge - Hive (USA) (En,Fr,Es)"
  ],
  [
    "BIIE",
    "Polarium Advance",
    2005,
    "Puzzle",
    "1",
    "Minimalist tile-flipping logic puzzler with 365 daily puzzles and a custom puzzle editor.",
    "Polarium Advance (USA)"
  ],
  [
    "BKWE",
    "Bookworm",
    2004,
    "Puzzle",
    "1",
    "Relaxing word-building tile puzzler where forming longer words extinguishes burning tiles.",
    "Bookworm (USA)"
  ],
  [
    "BKZE",
    "Banjo-Kazooie: Grunty's Revenge",
    2003,
    "Action-Adventure",
    "1",
    "Isometric collect-a-thon platformer bridging Banjo-Kazooie and Banjo-Tooie with Jiggy quests.",
    "Banjo-Kazooie - Grunty's Revenge (USA, Europe)"
  ],
  [
    "BLRE",
    "The Lord of the Rings: The Return of the King",
    2003,
    "Action RPG",
    "1–2",
    "Expanded loot-heavy Middle-earth action RPG with six heroes, rune crafting, and bonus arenas.",
    "Lord of the Rings, The - The Return of the King (USA, Europe) (En,Fr,De,Es,It)"
  ],
  [
    "BM5E",
    "Mario vs. Donkey Kong",
    2004,
    "Puzzle Platformer",
    "1",
    "Clever puzzle-platformer continuing Donkey Kong 94 as Mario rescues stolen Mini-Mario toys.",
    "Mario vs. Donkey Kong (USA, Australia)"
  ],
  [
    "BMEE",
    "Max Payne",
    2003,
    "Action Shooter",
    "1",
    "Surprisingly faithful isometric GBA adaptation with bullet-time diving, comic panels, and voice clips.",
    "Max Payne (USA)"
  ],
  [
    "BMGE",
    "Mario Golf: Advance Tour",
    2004,
    "Sports RPG",
    "1–4",
    "Camelot golf RPG blending accessible 3-click swings with character leveling and tournament play.",
    "Mario Golf - Advance Tour (USA)"
  ],
  [
    "BMHE",
    "Medal of Honor: Infiltrator",
    2003,
    "Action",
    "1–2",
    "Isometric WWII commando action game alternating stealth raids, vehicle turrets, and ambush stages.",
    "Medal of Honor - Infiltrator (USA, Europe) (En,Fr,De)"
  ],
  [
    "BMVE",
    "Mario Pinball Land",
    2004,
    "Pinball",
    "1",
    "Action-pinball adventure launching Mario through themed worlds to collect Stars and rescue Peach.",
    "Mario Pinball Land (USA, Australia)"
  ],
  [
    "BMXE",
    "Metroid: Zero Mission",
    2004,
    "Action-Adventure",
    "1",
    "Ground-up reimagining of the original Metroid on Zebes with crisp controls and a stealth epilogue.",
    "Metroid - Zero Mission (USA, Australia)"
  ],
  [
    "BN2E",
    "Naruto: Ninja Council 2",
    2006,
    "Action Platformer",
    "1–4",
    "Expanded action sequel featuring character switching during the Chunin Exams and multiplayer brawls.",
    "Naruto - Ninja Council 2 (USA)"
  ],
  [
    "BNFE",
    "Need for Speed: Underground 2",
    2004,
    "Racing",
    "1–4",
    "Expanded street racer adding free-roam Bayview districts, custom upgrades, and drift races.",
    "Need for Speed - Underground 2 (USA, Europe) (En,Fr,De,It)"
  ],
  [
    "BNSE",
    "Need for Speed: Underground",
    2003,
    "Racing",
    "1–4",
    "Street-tuning night racer with drag, drift, and circuit events built around Mode-7 tracks.",
    "Need for Speed - Underground (USA, Europe) (En,Fr,De,It)"
  ],
  [
    "BNTE",
    "Teenage Mutant Ninja Turtles",
    2003,
    "Beat 'em Up",
    "1",
    "Action-packed Turtles side-scroller giving each brother unique stages, vehicle levels, and Foot Clan bosses.",
    "Teenage Mutant Ninja Turtles (USA)"
  ],
  [
    "BNWE",
    "Need for Speed: Most Wanted",
    2005,
    "Racing",
    "1–4",
    "High-speed police-chase street racer pitting you against the Blacklist in customizable tuners.",
    "Need for Speed - Most Wanted (USA, Europe) (En,Fr,De,It)"
  ],
  [
    "BOCE",
    "The Urbz: Sims in the City",
    2004,
    "Simulation",
    "1–2",
    "Urban life-sim adventure expanding Bustin' Out with reputation factions, bayou mysteries, and minigames.",
    "Urbz, The - Sims in the City (USA, Europe) (En,Fr,De,Es,It,Nl)"
  ],
  [
    "BONE",
    "One Piece",
    2005,
    "Action Platformer",
    "1",
    "Punchy Dimps side-scrolling action platformer starring Luffy with crew-assist special attacks.",
    "One Piece (USA)"
  ],
  [
    "BPEE",
    "Pokémon Emerald Version",
    2005,
    "RPG",
    "1–4",
    "Expanded Hoenn RPG adventure featuring Rayquaza, animated sprites, and the post-game Battle Frontier.",
    "Pokemon - Emerald Version (USA, Europe)"
  ],
  [
    "BPFP",
    "Puyo Pop Fever",
    2004,
    "Puzzle",
    "1–4",
    "Fast-paced Puyo sequel introducing Fever Mode chain bursts and oversized multi-color drops.",
    "Puyo Pop Fever (Europe) (En,Fr,De,Es,It)"
  ],
  [
    "BPGE",
    "Pokémon LeafGreen Version",
    2004,
    "RPG",
    "1–4",
    "Companion remake of the original Kanto adventure with version-exclusive Pokémon and wireless link support.",
    "Pokemon - LeafGreen Version (USA, Europe)"
  ],
  [
    "BPIE",
    "It's Mr. Pants",
    2004,
    "Puzzle",
    "1",
    "Offbeat Rare crayon-art block-placing puzzler challenging you to form clean rectangular shapes.",
    "It's Mr. Pants (USA, Europe)"
  ],
  [
    "BPPE",
    "Pokémon Pinball: Ruby & Sapphire",
    2003,
    "Pinball",
    "1",
    "Fast-paced pinball game with Ruby and Sapphire tables where you catch and evolve Hoenn Pokémon.",
    "Pokemon Pinball - Ruby _ Sapphire (USA)"
  ],
  [
    "BPRE",
    "Pokémon FireRed Version",
    2004,
    "RPG",
    "1–4",
    "Enhanced GBA remake of the original Kanto RPG with updated visuals and the Sevii Islands post-game.",
    "Pokemon - FireRed Version (USA, Europe)"
  ],
  [
    "BPYE",
    "Prince of Persia: The Sands of Time",
    2003,
    "Action-Adventure",
    "1",
    "Acrobatic 2D platforming adaptation featuring wall-runs, swordplay, and time-rewinding dagger powers.",
    "Prince of Persia - The Sands of Time (USA) (En,Fr,Es)"
  ],
  [
    "BR2E",
    "Mr. Driller 2",
    2005,
    "Puzzle Action",
    "1–2",
    "Frantic block-digging arcade puzzler where you race downward while managing air capsules.",
    "Mr. Driller 2 (USA)"
  ],
  [
    "BR3E",
    "R-Type III: The Third Lightning",
    2004,
    "Shoot 'em Up",
    "1",
    "Portable edition of the intense horizontal sci-fi shooter featuring three selectable Force pods.",
    "R-Type III - The Third Lightning (USA)"
  ],
  [
    "BR5E",
    "Mega Man Battle Network 6: Cybeast Gregar",
    2006,
    "Action RPG",
    "1–2",
    "Polished finale of the Battle Network series introducing Cross System and Beast Out transformations.",
    "Mega Man - Battle Network 6 - Cybeast Gregar (USA)"
  ],
  [
    "BR6E",
    "Mega Man Battle Network 6: Cybeast Falzar",
    2006,
    "Action RPG",
    "1–2",
    "Companion series finale featuring aerial Cybeast Falzar forms and exclusive LinkNavis.",
    "Mega Man - Battle Network 6 - Cybeast Falzar (USA)"
  ],
  [
    "BRAE",
    "Racing Gears Advance",
    2005,
    "Racing",
    "1–4",
    "Polished isometric arcade racer featuring slick drift physics, car upgrades, and turbo boosts.",
    "Racing Gears Advance (USA)"
  ],
  [
    "BRBE",
    "Mega Man Battle Network 5: Team ProtoMan",
    2005,
    "Action RPG",
    "1–2",
    "Adds turn-based Liberation Missions where ProtoMan's squad reclaims Nebula-occupied cyber territory.",
    "Mega Man - Battle Network 5 - Team Protoman (USA)"
  ],
  [
    "BREE",
    "Riviera: The Promised Land",
    2005,
    "RPG",
    "1",
    "Stylized Sting RPG combining point-and-click exploration with tactical limited-use weapon mastery.",
    "Riviera - The Promised Land (USA)"
  ],
  [
    "BRIJ",
    "Rhythm Tengoku",
    2006,
    "Rhythm",
    "1",
    "Infectious one-button rhythm game from the WarioWare team with crisp timing cues and quirky vignettes.",
    "Rhythm Tengoku (Japan)"
  ],
  [
    "BRKE",
    "Mega Man Battle Network 5: Team Colonel",
    2005,
    "Action RPG",
    "1–2",
    "Companion Liberation Mission edition led by Colonel with exclusive Chaos Unisons and allies.",
    "Mega Man - Battle Network 5 - Team Colonel (USA)"
  ],
  [
    "BRLE",
    "Rebelstar: Tactical Command",
    2005,
    "Tactical RPG",
    "1–2",
    "X-COM creator Julian Gollop's squad-based sci-fi turn-based tactics game with destructible cover.",
    "Rebelstar - Tactical Command (USA)"
  ],
  [
    "BSBE",
    "Sonic Battle",
    2004,
    "Fighting",
    "1–4",
    "Isometric 3D arena fighter where you train Emerl the Gizoid by copying moves from Sonic characters.",
    "Sonic Battle (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "BSKE",
    "Summon Night: Swordcraft Story 2",
    2006,
    "Action RPG",
    "1–2",
    "Sequel expanding weapon crafting, guardian beasts, and fast-paced 2D dungeon battles.",
    "Summon Night - Swordcraft Story 2 (USA)"
  ],
  [
    "BSME",
    "Metal Slug Advance",
    2004,
    "Run and Gun",
    "1",
    "Crisp 2D run-and-gun action introducing collectible tactical cards and mission-based island stages.",
    "Metal Slug Advance (USA)"
  ],
  [
    "BSOE",
    "Shaman King: Master of Spirits",
    2004,
    "Action-Adventure",
    "1",
    "Konami Metroidvania-style action platformer built by the Castlevania GBA team with collectible spirits.",
    "Shaman King - Master of Spirits (USA)"
  ],
  [
    "BSRE",
    "Wade Hixton's Counter Punch",
    2004,
    "Sports",
    "1",
    "Humorous Punch-Out!!-inspired boxing adventure with animated cartoon rivals and counter-timing duels.",
    "Wade Hixton's Counter Punch (USA, Europe)"
  ],
  [
    "BSXE",
    "SSX 3",
    2003,
    "Sports",
    "1–4",
    "Full-3D handheld snowboarding feat featuring connected peak runs and stylish trick combos.",
    "SSX 3 (USA, Europe)"
  ],
  [
    "BTAE",
    "Astro Boy: Omega Factor",
    2004,
    "Action",
    "1",
    "Treasure's acclaimed action brawler and shooter celebrating Osamu Tezuka's universe with deep upgrades.",
    "Astro Boy - Omega Factor (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "BTGE",
    "Top Gear Rally",
    2003,
    "Racing",
    "1",
    "Smooth pseudo-3D off-road rally racer by Tantalus with realistic weather and car damage.",
    "Top Gear Rally (USA)"
  ],
  [
    "BTME",
    "Mario Tennis: Power Tour",
    2005,
    "Sports RPG",
    "1–4",
    "Story-driven tennis RPG from Camelot featuring training minigames, Power Shots, and doubles matches.",
    "Mario Tennis - Power Tour (USA, Australia) (En,Fr,De,Es,It)"
  ],
  [
    "BTOE",
    "Tony Hawk's Underground",
    2003,
    "Sports",
    "1–4",
    "Story-driven portable skating adventure with custom trick creation and off-board goals.",
    "Tony Hawk's Underground (USA, Europe)"
  ],
  [
    "BULE",
    "Ultimate Spider-Man",
    2005,
    "Action Platformer",
    "1",
    "Comic-styled action platformer alternating between agile Spider-Man stages and destructive Venom levels.",
    "Ultimate Spider-Man (USA)"
  ],
  [
    "BVAJ",
    "bit Generations: Coloris",
    2006,
    "Puzzle",
    "1",
    "Color-gradient matching puzzle game with tranquil presentation and escalating strategic depth.",
    "bit Generations - Coloris (Japan) (En)"
  ],
  [
    "BVBJ",
    "bit Generations: Dialhex",
    2006,
    "Puzzle",
    "1",
    "Falling-triangle puzzle game where rotating triangular clusters forms color-matched hexagons.",
    "bit Generations - Dialhex (Japan) (En)"
  ],
  [
    "BVCJ",
    "bit Generations: Dotstream",
    2006,
    "Racing",
    "1–4",
    "Sleek neon line-racing arcade game built around slipstreaming, boost lanes, and hypnotic audio.",
    "bit Generations - Dotstream (Japan) (En)"
  ],
  [
    "BVDJ",
    "bit Generations: Boundish",
    2006,
    "Sports",
    "1–2",
    "Stylish reimagining of classic paddle-and-ball arcade games with five minimalist rule variants.",
    "bit Generations - Boundish (Japan) (En)"
  ],
  [
    "BVEJ",
    "bit Generations: Orbital",
    2006,
    "Puzzle Action",
    "1",
    "Minimalist gravity-slingshot game where you orbit stars to absorb smaller moons and grow into a planet.",
    "bit Generations - Orbital (Japan) (En)"
  ],
  [
    "BVGJ",
    "bit Generations: Soundvoyager",
    2006,
    "Rhythm",
    "1",
    "Audio-first experimental action game guided by stereo sound cues instead of visual clutter.",
    "bit Generations - Soundvoyager (Japan) (En)"
  ],
  [
    "BVHJ",
    "bit Generations: Digidrive",
    2006,
    "Puzzle Action",
    "1–2",
    "Fast-paced traffic-sorting arcade game directing colored vehicles through a pulsing four-way intersection.",
    "bit Generations - Digidrive (Japan) (En)"
  ],
  [
    "BY6E",
    "Yu-Gi-Oh! Ultimate Masters: World Championship 2006",
    2006,
    "Card Strategy",
    "1–2",
    "Comprehensive GBA dueling title with over 2,000 cards, duel puzzles, and theme challenges.",
    "Yu-Gi-Oh! - Ultimate Masters - World Championship Tournament 2006 (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "BYUE",
    "Yggdra Union: We'll Never Fight Alone",
    2006,
    "Tactical RPG",
    "1",
    "Distinctive card-driven strategy RPG featuring formation unions and dramatic real-time clash sequences.",
    "Yggdra Union - We'll Never Fight Alone (USA)"
  ],
  [
    "BYWE",
    "Yu-Gi-Oh! World Championship Tournament 2004",
    2004,
    "Card Strategy",
    "1–2",
    "Streamlined competitive card simulator packed with over 1,100 cards and official tournament rules.",
    "Yu-Gi-Oh! - World Championship Tournament 2004 (USA) (En,Ja,Fr,De,Es,It)"
  ],
  [
    "BZ3E",
    "Mega Man Zero 3",
    2004,
    "Action Platformer",
    "1",
    "Series peak action platformer featuring Recoil Rod traversal, chip customization, and Omega showdown.",
    "Mega Man Zero 3 (USA)"
  ],
  [
    "BZ4E",
    "Final Fantasy IV Advance",
    2005,
    "RPG",
    "1",
    "Enhanced portable edition of Cecil's classic RPG journey with party switching and Lunar Ruins bonus trials.",
    "Final Fantasy IV Advance (USA)"
  ],
  [
    "BZ5E",
    "Final Fantasy V Advance",
    2006,
    "RPG",
    "1",
    "Celebrated job-system RPG enhanced with four new jobs, improved translation, and the Sealed Temple dungeon.",
    "Final Fantasy V Advance (USA)"
  ],
  [
    "BZ6E",
    "Final Fantasy VI Advance",
    2007,
    "RPG",
    "1",
    "Portable edition of the beloved ensemble RPG with new Espers, revised script, and Dragon's Den endgame.",
    "Final Fantasy VI Advance (USA)"
  ],
  [
    "BZME",
    "The Legend of Zelda: The Minish Cap",
    2005,
    "Action-Adventure",
    "1",
    "Top-down Zelda adventure where Link shrinks to miniature size with Ezlo to restore the Picori Blade.",
    "Legend of Zelda, The - The Minish Cap (USA)"
  ],
  [
    "BZPE",
    "Dr. Mario & Puzzle League",
    2005,
    "Puzzle",
    "1–2",
    "Double puzzle cartridge pairing capsule-matching Dr. Mario with frantic block-swapping Puzzle League.",
    "2 Games in One! - Dr. Mario + Puzzle League (USA)"
  ],
  [
    "FADE",
    "Classic NES Series: Castlevania",
    2004,
    "Action Platformer",
    "1",
    "Simon Belmont's classic whip-cracking ascent through Dracula's castle on GBA.",
    "Classic NES Series - Castlevania (USA)"
  ],
  [
    "FBME",
    "Classic NES Series: Bomberman",
    2004,
    "Action",
    "1",
    "Original 50-stage maze-blasting arcade action game from Hudson Soft.",
    "Classic NES Series - Bomberman (USA, Europe)"
  ],
  [
    "FDKE",
    "Classic NES Series: Donkey Kong",
    2004,
    "Platformer",
    "1–2",
    "Arcade-style NES classic pitting Mario against Donkey Kong across girder and rivet stages.",
    "Classic NES Series - Donkey Kong (USA, Europe)"
  ],
  [
    "FDME",
    "Classic NES Series: Dr. Mario",
    2004,
    "Puzzle",
    "1–2",
    "Timeless virus-clearing falling-capsule puzzler with two-player wireless/link support.",
    "Classic NES Series - Dr. Mario (USA, Europe)"
  ],
  [
    "FEBE",
    "Classic NES Series: Excitebike",
    2004,
    "Racing",
    "1",
    "Side-scrolling motocross stunt racer complete with the classic custom track designer.",
    "Classic NES Series - Excitebike (USA, Europe)"
  ],
  [
    "FICE",
    "Classic NES Series: Ice Climber",
    2004,
    "Platformer",
    "1–2",
    "Vertical mallet-smashing mountain climb supporting two-player simultaneous play.",
    "Classic NES Series - Ice Climber (USA, Europe)"
  ],
  [
    "FLBE",
    "Classic NES Series: Zelda II: The Adventure of Link",
    2004,
    "Action RPG",
    "1",
    "Side-scrolling action-RPG sequel to the original Zelda faithfully preserved for GBA.",
    "Classic NES Series - Zelda II - The Adventure of Link (USA, Europe)"
  ],
  [
    "FMRE",
    "Classic NES Series: Metroid",
    2004,
    "Action-Adventure",
    "1",
    "Original 8-bit Zebes exploration adventure reissued on GBA with built-in save support.",
    "Classic NES Series - Metroid (USA, Europe)"
  ],
  [
    "FP7E",
    "Classic NES Series: Pac-Man",
    2004,
    "Action",
    "1–2",
    "Classic maze-chasing arcade icon faithfully recreated for Game Boy Advance.",
    "Classic NES Series - Pac-Man (USA, Europe)"
  ],
  [
    "FSME",
    "Classic NES Series: Super Mario Bros.",
    2004,
    "Platformer",
    "1–2",
    "Official Game Boy Advance reissue of the iconic 1985 Mushroom Kingdom platformer.",
    "Classic NES Series - Super Mario Bros. (USA, Europe)"
  ],
  [
    "FXVE",
    "Classic NES Series: Xevious",
    2004,
    "Shoot 'em Up",
    "1–2",
    "Pioneering vertical arcade shooter with air-to-air blasters and ground-targeting bombs.",
    "Classic NES Series - Xevious (USA, Europe)"
  ],
  [
    "FZLE",
    "Classic NES Series: The Legend of Zelda",
    2004,
    "Action-Adventure",
    "1",
    "Portable reissue of Link's original open-world Hyrule adventure with battery save.",
    "Classic NES Series - The Legend of Zelda (USA, Europe)"
  ],
  [
    "KYGE",
    "Yoshi Topsy-Turvy",
    2005,
    "Platformer",
    "1",
    "Tilt-sensor platformer where tipping the handheld shifts gravity and reshapes storybook stages.",
    "Yoshi Topsy-Turvy (USA)"
  ],
  [
    "RZWE",
    "WarioWare: Twisted!",
    2005,
    "Party",
    "1",
    "Gyroscope-powered microgame sequel packed with tilt-and-spin challenges and quirky souvenir toys.",
    "WarioWare - Twisted! (USA, Australia)"
  ],
  [
    "U32E",
    "Boktai 2: Solar Boy Django",
    2004,
    "Action RPG",
    "1–4",
    "Expanded solar-action RPG adding melee weapons, weapon forging, and deeper dungeon exploration.",
    "Boktai 2 - Solar Boy Django (USA)"
  ],
  [
    "U33J",
    "Boktai 3: Sabata's Counterattack",
    2005,
    "Action RPG",
    "1–4",
    "Japan-exclusive trilogy finale introducing Solar Bike races and Trance transformations.",
    "Shin Bokura no Taiyou - Gyakushuu no Sabata (Japan)"
  ],
  [
    "U3IE",
    "Boktai: The Sun Is in Your Hand",
    2003,
    "Action-Adventure",
    "1–4",
    "Hideo Kojima-produced vampire-hunting stealth RPG originally powered by a real cartridge solar sensor.",
    "Boktai - The Sun Is in Your Hand (USA)"
  ],
  [
    "V49E",
    "Drill Dozer",
    2006,
    "Action Platformer",
    "1",
    "Game Freak's gear-shifting drill platformer starring Jill piloting a mechanized dozer with built-in rumble.",
    "Drill Dozer (USA)"
  ]
];
