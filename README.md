# Ultimate TOD

A transit-oriented development mod for Subway Builder. Draw a zone around a station, choose how dense it gets and who pays for it, and watch new streets and towers go up while people and jobs move in.

![A District around 12th St, 19th St and 9th St/Oak St stations in downtown Oakland](images/hero.png)

## What it does

### Zones

Outline an area that reaches within 800 m of a station. The closer land is to the station, the more it can hold: land within 400 m counts fully, 400 to 800 m less, and 800 to 1,200 m only a little. Pick a density (Low-Rise, Mid-Rise, High-Rise or District) and a mix of housing, offices or both.

To expand or reshape a zone, press Edit Outline on its card, or Edit a Zone's Outline at the top of the panel. Drag a corner to move it, drag the dot in the middle of a side to add one, and right-click a corner to remove it. The panel shows the new room for people and the price before you save. Buildings inside the new outline stay, the ones outside it go, and new ones go up on the added land over time. If a rezoned zone was already finished, that land waits for its own permits. Nobody has to leave: people from the buildings that go move within the zone.

To remove a zone, press Delete a Zone or Protected Area and click it on the map, then confirm. Its buildings and the people it brought go away, and the game's own buildings come back. Money spent isn't refunded.

### Two ways to build

- Rezone (US style): pay a small planning fee. After permits (5 days, or 8 for a District), private developers build at a pace set by ridership, city growth and how many lines meet at the station. You earn nothing directly, only the extra fares.
- Fund it (Hong Kong style): pay for demolition and construction up front. It's finished in 6 days (10 for a District) and earns rent: each game day pays a month of it. Rents are higher downtown, near lots of jobs and people, and at stations with more lines. The Financial Terminal lists rent under Revenue, next to fares. You can fund a rezoned zone later to speed it up.

A new line or stop in reach of a zone counts right away: its riders and the extra line speed up growth, and a funded zone's rent goes up. A line has to stop there to count. Once the zone is finished, its card offers a new round of building. The zone gets room for more people, and taller buildings replace some of the old ones, starting nearest the new stop. Buildings you edited stay as they are.

### Hubs

Any station can get towers, but more lines bring more people: a two-line stop fills 1.5 times as fast as a one-line stop and holds 1.4 times as many, and a four-line hub fills 2.5 times as fast and holds 2.2 times as many. Three or more lines can support a District, and nearby zones can merge into one. A merged District keeps the outline of every zone in it and at least as much room as they had, and you can leave zones out of the merge.

### Buildings

Each zone gets new streets and buildings laid out along the city's real road network. Draw Streets lets you add your own; the first row of buildings along a new street is rebuilt to face it, and the rest stay put. Buildings you edited are only trimmed if the street runs through them. Erase Streets removes one with a click. It works on streets the mod added, and on the city's own streets anywhere on the map, one block at a time, so you can clear a block and draw a different street there. Drag a Box removes every street with at least half its length inside the box, except freeways, and Undo takes back the last click or box. Click a removed block to bring it back. You can build tracks across a removed street as if it weren't there. The game's own road data stays as it is, so commuters still drive the old routes. Turning off Auto grid stops the mod from adding streets, so the blocks you draw are the only new ones. Nothing is built on water, and water adds no room to a zone. There are over 220 building designs. Towers are mostly sensible boxes with the odd landmark. The tallest get their own supertall designs, with setbacks, fins, pinnacles and open crowns, and tops that stay broad. Mid-rise blocks include Paris-style mansards, Barcelona courtyard blocks, brick lofts, arcades and bay-fronted flats, and low-rise includes gabled houses, brownstones, canal houses, triple-deckers and cottage courts. A big lot often becomes a row of separate buildings, and buildings widen into the middle of their block instead of leaving it empty. There is no cap on how many buildings a zone gets. Towers cluster near the station and very tall ones are rare. They rise as construction progresses, cranes included, and the game's old buildings disappear as each lot starts. You can set a height limit per zone with a slider from 60 m to 1,000 m: the zone builds its signature tower first, on a lot near the station sized for that height. Each signature tower gets its own proportions, never slimmer than about 1:9 for its height and ranging from a deep block to a long slab, and the rest step down from there. Changing the limit later only changes tower heights: every building keeps its place, footprint and design, and the ones you edited aren't touched. With no limit, a rare tower can pass 550 m. Mid-rise blocks run 5 to 12 storeys and can take up a whole block like a tower lot. Neighbours along a street touch, and many designs fill their lot to its edges. Most tall towers stand on a podium. Where streets meet at an angle, the leftover ground gets a building shaped to fit, or a pocket park if it is too small; these odd-corner buildings add no residents. Near airports, buildings also stay under the standard height limits around each runway: 45 m within 4 km, rising on a cone further out, and lower in the approach paths off each runway end. Turn on Show airport height limits at the top of the panel to see them colored on the map; they also show while you draw a zone. You can rename any zone from its options. If you don't like a building, press Edit a Building and click it. The panel shows a picture of its design, and See All opens a catalog of every design it could have, drawn at the building's own size; click one to put it on the map. You can also set its width, depth and height to the metre (typed or with sliders), move it anywhere in its zone, or remove it. Tall towers also have a Podium switch. To turn it, use the Turn slider or hold the right mouse button on the building and drag sideways; Shift turns it in steps of 15°. Copy places the same building again anywhere in your zones, as often as you like, without adding residents. Odd-corner buildings can't be moved, turned or copied. Removed buildings show as grey outlines while the tool is open, and clicking one lets you bring it back. When a building is moved or removed, any of the game's old buildings on the empty spot come back. Edits only change what you see, not how many people the zone holds, and they stay when the zone is laid out again or merged into a District. Under Display, new buildings can use the normal colours, stand out, or use shades of the building colour from the game's map palette, and new streets can match the map's road colour, use the mod's blue, or take a colour you pick. To keep a park or a historic block as it is, outline it as a protected area: nothing new goes up there, growth skips it, and the zone's room for people shrinks to match. The Delete tool removes protected areas as well as zones.

Wipe Buildings clears land anywhere on the map. Drag a box and every building with its middle inside goes, the city's and the mod's, or click them one at a time. Undo takes back the last click or box, and Bring Back does the reverse. Tracks can go where a wiped building stood without paying to demolish it. The people who live and work there stay.

In a tilted view, buildings hide the transit lines behind them. The lines come back on top while the game's construction panel is open, and Hide transit lines behind buildings in the panel turns this off.

### Growth near transit

The city grows about 1% a year, mostly near stations, so places without transit barely grow once your network spreads. A ceiling stops a brand-new first line from soaking up all the growth. TOD zones add more on top as they lease up:
- Busy hubs fill faster. Funded zones fill about ten times as fast as rezoned ones, so a busy one is nearly full within a month of being finished.
- Some newcomers move in from areas without transit. No place loses more than 20% of its people or jobs.
- Rezoned developers slow down while too much of what they built sits empty.

### Organic growth

Stations with service slowly attract development on their own, even without a zone.

## Screenshots

![A High-Rise zone at Colma station, still under construction](images/colma.png)

![Zones at Broadmoor and Colma stations, with cranes on the lots still being built](images/broadmoor-colma.png)

![The Ultimate TOD panel over San Francisco, with the Symphony zone under construction and SFO's height limits shown in green](images/panel-sf.png)

![Airport height limits around SFO and Oakland airports, with approach funnels off each runway](images/airport-limits.png)

## Install

In Railyard, search for Ultimate TOD and install it.

To install by hand, download `ultimate-tod-<version>.zip` from [Releases](https://github.com/jjjakettt/ultimate-tod/releases), make a folder named `ultimate-tod` in the game's mods folder (on macOS, `~/Library/Application Support/metro-maker4/mods/`), and unzip the files into it. Then enable it in the game's mod settings and restart.

Open the Ultimate TOD panel and press Draw a TOD Zone to start.

## Saves

The game rebuilds demand from its own city data when a save loads. Ultimate TOD records what it adds for each playthrough and replays it after loading, so your zones, buildings and new residents come back. Anything recorded after the save's time is dropped, so loading an older save rewinds TOD too. Saves still open with the mod turned off; they just won't have the TOD changes.

## Compatibility

Made for Subway Builder 1.8. It adds its own demand points and commuter groups through the official mod API, so other mods that change demand may stack with it in odd ways.

## For developers

One source file builds two versions:

```bash
node scripts/build.js
```

- `dist/release/ultimate-tod/`: what players get.
- `dist/dev/ultimate-tod/`: adds testing tools (Skip 2 Weeks, Finish Now, Run Development Cycle Now, Wipe All TOD Changes) and console logging. Code between `// @dev-start` and `// @dev-end` only goes into this build.
- `dist/ultimate-tod-<version>.zip`: the release build, ready for a GitHub release.

`scripts/install-local.sh dev|release` installs a build into your own game on macOS.

## License

[MIT](LICENSE)
