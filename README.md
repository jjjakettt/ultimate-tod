# Ultimate TOD

A transit-oriented development mod for Subway Builder. Draw a zone around a station, choose how dense it gets and who pays for it, and watch new streets and towers go up while people and jobs move in.

![A District around 12th St, 19th St and 9th St/Oak St stations in downtown Oakland](images/hero.png)

## What it does

### Zones

Outline an area that reaches within 800 m of a station. The closer land is to the station, the more it can hold: land within 400 m counts fully, 400 to 800 m less, and 800 to 1,200 m only a little. Pick a density (Low-Rise, Mid-Rise, High-Rise or District) and a mix of housing, offices or both.

To remove a zone, press Delete a Zone and click it on the map, then confirm. Its buildings and the people it brought go away, and the game's own buildings come back. Money spent isn't refunded.

### Two ways to build

- Rezone (US style): pay a small planning fee. After permits, private developers build at a pace set by ridership, city growth and how many lines meet at the station. You earn nothing directly, only the extra fares.
- Fund it (Hong Kong style): pay for demolition and construction up front. It's built in about two months and the rent pays you back. You can fund a rezoned zone later to speed it up.

### Hubs

Stations where more lines meet build faster and hold more. Developers won't put towers at a one-line stop unless you fund them. Three or more lines can support a District, and nearby zones can merge into one.

### Buildings

Each zone gets new streets and buildings laid out along the city's real road network. There are over 70 building designs, mostly sensible boxes with the odd landmark. Towers cluster near the station and very tall ones are rare. They rise as construction progresses, cranes included, and the game's old buildings disappear as each lot starts. You can set a height limit per zone. Near airports, buildings also stay under the standard height limits around each runway: 45 m within 4 km, rising on a cone further out, and lower in the approach paths off each runway end. Press Show Airport Heights at the top of the panel to see them colored on the map; they also show while you draw a zone. To keep a park or a historic block as it is, outline it as a protected area: nothing new goes up there, growth skips it, and the zone's room for people shrinks to match.

### Growth near transit

The city grows about 1% a year, mostly near stations, so places without transit barely grow once your network spreads. A ceiling stops a brand-new first line from soaking up all the growth. TOD zones add more on top as they lease up:
- Busy hubs fill faster.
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
