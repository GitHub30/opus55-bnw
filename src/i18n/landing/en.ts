/**
 * Landing page strings — English (source of truth for keys).
 * `ui.*` keys are runtime strings: postbuild inlines them into each page so the landing script needs
 * no dictionary download. Every [data-i18n] key used by index.html must exist here.
 */
export default {
  // ── meta / SEO
  'meta.title': 'STEELWAKE — Photoreal 3D Naval Siege Strategy | Free Browser Game',
  'meta.description':
    'STEELWAKE is a free photoreal 3D naval strategy game for your browser. Build warships, submarines and aircraft and break the enemy fortress across the strait.',
  'meta.ogTitle': 'STEELWAKE — Naval Siege Strategy in Photoreal 3D',
  'meta.ogDescription':
    'Command the Azure Fleet: build warships, submarines and aircraft, push across a living ocean and bring down the Ember Armada’s citadel. Free in your browser, no download.',
  'meta.ogImageAlt': 'Warships, aircraft and a submarine clash across a photoreal 3D strait in STEELWAKE.',
  'meta.keywords':
    'naval strategy game, browser game, 3D strategy game, real-time strategy, tower defense, warships, submarines, free online game, WebGPU game',
  'meta.alternateName': 'STEELWAKE: Naval Siege 3D',
  'meta.appDescription':
    'Free real-time naval siege strategy game in photoreal 3D. Runs in modern web browsers with WebGPU, installs as an app and works offline.',
  'meta.howtoName': 'How to play STEELWAKE',
  'manifest.description':
    'Free real-time naval siege strategy game in photoreal 3D. Build warships, submarines and aircraft, push across a living ocean and break the enemy fortress. Works offline.',
  'manifest.shot.wide':
    'A naval battle in STEELWAKE: warships, submarines and aircraft fight across a photoreal strait',
  'manifest.shot.narrow': 'STEELWAKE on a phone: start a battle with one tap',
  'manifest.shortcut.name': 'Play now',
  'manifest.shortcut.short': 'Play',
  'manifest.shortcut.description': 'Start STEELWAKE straight away',

  // ── navigation
  'nav.skip': 'Skip to content',
  'nav.label': 'Main',
  'nav.home': 'STEELWAKE — back to top',
  'nav.features': 'Features',
  'nav.howto': 'How to play',
  'nav.units': 'Fleet',
  'nav.faq': 'FAQ',

  // ── runtime UI (inlined per page)
  'ui.theme.button': 'Color theme',
  'ui.theme.label': 'Color theme: {mode}',
  'ui.theme.system': 'System',
  'ui.theme.light': 'Light',
  'ui.theme.dark': 'Dark',
  'ui.lang.label': 'Language',
  'ui.install': 'Install',
  'ui.install.label': 'Install STEELWAKE as an app',
  'ui.play.loading': 'Loading the fleet…',
  'ui.play.error': 'The game could not be loaded. Check your connection and try again.',
  'ui.update.text': 'A new version of STEELWAKE is ready.',
  'ui.update.reload': 'Reload',
  'ui.close': 'Close',
  'ui.offline.ready': 'STEELWAKE is ready to play offline.',
  'ui.start.title': 'Ready to deploy?',
  'ui.start.text': 'Tap start to launch STEELWAKE in full screen.',
  'ui.start.button': 'Start',
  'ui.start.cancel': 'Not now',

  // ── hero
  'hero.eyebrow': 'Real-time naval siege · Photoreal 3D',
  'hero.tagline': 'Hold the strait. Break the citadel.',
  'hero.lede':
    'Build warships, submarines and aircraft, send them across a living ocean and bring down the Ember Armada’s fortress — in cinematic 3D, right in your browser.',
  'hero.play': 'Play now',
  'hero.howto': 'How to play',
  'hero.alt':
    'A STEELWAKE battle: warships ride the swell across a sunlit strait while aircraft streak overhead and a submarine glides beneath the surface.',
  'hero.fact.free': 'Free to play',
  'hero.fact.instant': 'No download',
  'hero.fact.offline': 'Works offline',
  'hero.fact.langs': '5 languages',
  'hero.scroll': 'Scroll to features',

  // ── features
  'features.eyebrow': 'Why STEELWAKE',
  'features.title': 'Naval warfare, rendered like cinema',
  'features.intro':
    'A fast lane-strategy game with the look of a film. Every hull, wave and explosion is generated in real time on your own device.',
  'features.ocean.title': 'A living, photoreal ocean',
  'features.ocean.text':
    'Rolling swells, foam and spray above the waterline — and a cutaway view of the deep below, where submarines hunt in the blue.',
  'features.fronts.title': 'Three fronts at once',
  'features.fronts.text':
    'Run a shipyard, a submarine pen and an airfield in parallel. Mix hulls, hunters and wings to crack any defence.',
  'features.fortress.title': 'Upgrade your fortress',
  'features.fortress.text':
    'Invest in income, storage, build speed, armour, coastal batteries and new technology that unlocks heavier tiers.',
  'features.specials.title': 'Decisive special strikes',
  'features.specials.text':
    'Call in an artillery barrage, a cruise-missile salvo, a sonar pulse or a fleet-wide repair at exactly the right moment.',
  'features.campaign.title': 'Twelve stages, seven skies',
  'features.campaign.text':
    'Fight from first light to nightfall through squalls, golden hours and storms, then test yourself in skirmish mode. Every finished battle is ranked online.',
  'features.anywhere.title': 'Play anywhere',
  'features.anywhere.text':
    'Keyboard, mouse or touch. Install it as an app, play full-screen in landscape and keep playing offline.',

  // ── how to play
  'howto.eyebrow': 'How to play',
  'howto.title': 'Four steps to command the strait',
  'howto.intro':
    'Battles last about 4–12 minutes. Your ships fight on their own — your job is the economy, production and timing.',
  'howto.step1.title': 'Grow your economy',
  'howto.step1.text':
    'Supply arrives every second. Upgrade the refinery early so your income keeps pace with the battle.',
  'howto.step2.title': 'Build a balanced fleet',
  'howto.step2.text':
    'Queue surface ships, submarines and aircraft on three lines. Each one counters something different, so mix them.',
  'howto.step3.title': 'Push the lane',
  'howto.step3.text':
    'Your units advance toward the enemy and engage whatever they meet. Watch the front and reinforce wherever it bends.',
  'howto.step4.title': 'Strike and finish',
  'howto.step4.text':
    'Use specials to break a stalemate, research heavier tiers, and sink the Ember Armada’s citadel to win.',
  'controls.title': 'Controls',
  'controls.keyboard': 'Keyboard',
  'controls.mouse': 'Mouse',
  'controls.touch': 'Touch',
  'controls.k.units': 'Build ships and submarines',
  'controls.k.air': 'Build aircraft',
  'controls.k.upgrades': 'Fortress upgrades',
  'controls.k.specials': 'Special strikes',
  'controls.k.pause': 'Pause',
  'controls.k.speed': 'Game speed',
  'controls.k.pan': 'Pan along the lane',
  'controls.k.jump': 'Jump to your or the enemy fortress',
  'controls.k.zoom': 'Zoom',
  'controls.k.menu': 'Menu or cancel',
  'controls.m.click': 'Click',
  'controls.m.clickText': 'Build, upgrade or fire a special',
  'controls.m.drag': 'Drag',
  'controls.m.dragText': 'Pan along the battle lane',
  'controls.m.wheel': 'Wheel',
  'controls.m.wheelText': 'Zoom in and out',
  'controls.m.aim': 'Click the sea',
  'controls.m.aimText': 'Aim a targeted special',
  'controls.m.right': 'Right-click',
  'controls.m.rightText': 'Cancel targeting',
  'controls.t.tap': 'Tap',
  'controls.t.tapText': 'Build, upgrade or fire a special',
  'controls.t.swipe': 'Swipe',
  'controls.t.swipeText': 'Pan along the battle lane',
  'controls.t.pinch': 'Pinch',
  'controls.t.pinchText': 'Zoom in and out',
  'controls.t.aim': 'Tap the sea',
  'controls.t.aimText': 'Aim a targeted special',
  'controls.t.map': 'Tap the minimap',
  'controls.t.mapText': 'Jump the camera there',

  // ── units
  'units.eyebrow': 'The fleet',
  'units.title': 'Twelve units across sea, depth and sky',
  'units.intro':
    'Three production lines build in parallel. Unlock heavier tiers with technology and combine domains — every unit has a counter.',
  'units.surface.title': 'Surface fleet',
  'units.surface.line': 'Built at the shipyard',
  'units.sub.title': 'Submarines',
  'units.sub.line': 'Built at the sub pen',
  'units.air.title': 'Air wing',
  'units.air.line': 'Built at the airfield',
  'units.tier1': 'Tier 1',
  'units.tier2': 'Tier 2',
  'units.tier3': 'Tier 3',
  'units.hotkey': 'Hotkey',
  'units.patrol.name': 'Patrol Boat',
  'units.patrol.text': 'Fast and cheap. A 30 mm autocannon screens the lane in the opening minutes.',
  'units.corvette.name': 'Corvette',
  'units.corvette.text': 'A 76 mm gun, anti-submarine rockets and a short-range missile shield.',
  'units.destroyer.name': 'Destroyer',
  'units.destroyer.text': 'The all-rounder: 127 mm gun, torpedoes, vertical-launch missiles and close-in defence.',
  'units.cruiser.name': 'Cruiser',
  'units.cruiser.text': 'Long-range anti-ship missiles under a wide air-defence umbrella.',
  'units.battleship.name': 'Battleship',
  'units.battleship.text': 'Three heavy triple turrets and armour that shrugs off punishment.',
  'units.carrier.name': 'Carrier',
  'units.carrier.text': 'A floating airfield that launches strike drones while its guns guard the deck.',
  'units.attackSub.name': 'Attack Submarine',
  'units.attackSub.text': 'A silent hunter that torpedoes ships and other submarines.',
  'units.missileSub.name': 'Missile Submarine',
  'units.missileSub.text': 'Fires cruise missiles at ships and fortresses from the deep, with torpedoes in reserve.',
  'units.helicopter.name': 'Helicopter',
  'units.helicopter.text': 'Rockets for surface targets and a dipping torpedo for submarines.',
  'units.fighter.name': 'Fighter',
  'units.fighter.text': 'Air-to-air missiles and a cannon to clear the skies.',
  'units.patrolPlane.name': 'Patrol Plane',
  'units.patrolPlane.text': 'A maritime hunter with anti-submarine torpedoes and an anti-ship missile.',
  'units.bomber.name': 'Bomber',
  'units.bomber.text': 'Slow and tough, with heavy bombs for warships and fortress walls.',

  // ── FAQ (also published as FAQPage structured data)
  'faq.eyebrow': 'FAQ',
  'faq.title': 'Questions, answered',
  'faq.q.free': 'Is STEELWAKE free?',
  'faq.a.free': 'Yes. STEELWAKE is completely free to play, with no ads, no in-app purchases and no account to create.',
  'faq.q.offline': 'Can I play offline?',
  'faq.a.offline':
    'Yes. After your first visit the game is stored on your device, so it starts and plays without a connection. Updates download automatically the next time you are online.',
  'faq.q.devices': 'Which devices and browsers are supported?',
  'faq.a.devices':
    'Browsers with WebGPU: recent Chrome or Edge (Windows, macOS, ChromeOS, Android), Safari 26 or later (Mac, iPhone, iPad) and Firefox 141 or later (Windows). Graphics quality adapts to your device automatically; browsers without WebGPU show a notice instead of the game.',
  'faq.q.languages': 'Which languages are available?',
  'faq.a.languages':
    'English, Japanese, Simplified Chinese, Korean and Vietnamese. STEELWAKE follows your browser language, and you can switch at any time from the language menu.',
  'faq.q.install': 'How do I install it as an app?',
  'faq.a.install':
    'In Chrome or Edge, use the Install button on this page or in the address bar. On iPhone or iPad, open the Share menu in Safari and choose Add to Home Screen. The installed app opens full-screen in landscape.',
  'faq.q.save': 'Where is my progress saved?',
  'faq.a.save':
    'Stage progress and settings are stored only in your browser on this device; clearing the site data resets them. Only two things are sent to a server: each finished battle’s result, for the online ranking, and anonymous diagnostics such as errors and crashes (you can turn them off in Settings).',
  'faq.q.ranking': 'Is there an online ranking?',
  'faq.a.ranking':
    'Yes. Every finished battle, win or lose, is registered automatically on a world ranking for its campaign stage or skirmish difficulty, under a commander name you choose. Results of battles played offline are sent the next time you are online.',
  'faq.q.privacy': 'Does STEELWAKE use cookies or tracking?',
  'faq.a.privacy':
    'No cookies, no ads and no third-party scripts. To find and fix bugs on devices we cannot test ourselves, the game sends anonymous diagnostics to its own server (a Cloudflare Worker): errors and crashes, frame rate, and browser and device details such as the User-Agent, screen and GPU. They carry only a random ID that changes on every visit, no IP address is stored (only a one-way daily hash to stop abuse), they are deleted after 90 days, and you can turn them off in Settings → Data → Send diagnostics. The online ranking stores only the commander name you choose, a random player ID and each battle’s result, score, stars, time and language — no account and no IP addresses.',

  // ── call to action
  'cta.title': 'The strait is waiting.',
  'cta.text': 'Free, instant and built for every screen. Launch STEELWAKE and take command of the Azure Fleet.',
  'cta.play': 'Play now',

  // ── footer
  'footer.tagline': 'An original naval siege strategy game in photoreal 3D, made for the open web.',
  'footer.explore': 'Explore',
  'footer.languages': 'Languages',
  'footer.credits': 'Own WebGPU engine · Rust/WebAssembly',
  'footer.licenses': 'Licenses',
  'footer.privacy': 'No cookies, no tracking',
  'footer.version': 'Version',
  'footer.top': 'Back to top',

  // ── 404 page
  'notfound.title': 'Page not found',
  'notfound.heading': 'Lost at sea',
  'notfound.text': 'The page you were looking for has drifted off the chart. Head back to port and rejoin the fleet.',
  'notfound.home': 'Back to STEELWAKE',

  'noscript': 'STEELWAKE needs JavaScript to run. Please enable it in your browser settings and reload the page.',
} as const satisfies Record<string, string>;
