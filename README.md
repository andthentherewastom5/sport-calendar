# My Sport

One calendar for all the sport I follow, with alerts built in.

- `build.mjs` collects the fixtures and writes `docs/sport.ics` (the calendar) and `docs/index.html` (a page listing it).
- `data/manual.json` holds the events entered by hand: snooker, Olympics, Winter Olympics and the 2030 men's World Cup.
- Alert times are in the `ALERT` block at the top of `build.mjs`.
- Darts only shows one player's matches. The player is `DARTS_PLAYER` in `build.mjs`.
- If a source breaks, its last good fixtures are kept and the scheduled run is marked as failed.

Run it with `node build.mjs` (Node 20 or newer).
