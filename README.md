# Forever AH Arbitrage

A local dashboard that pulls the WoW Forever auction houses from Blizzard's API every 20 minutes, keeps price/supply history, and finds:

- **Trade planner** (the first tab): your gold per character comes from the AltLedger addon (or type it in). A **This session** checklist at the top says what to do on each character, in login order: collect mail, relist expired auctions, cancel overpriced ones, buy, mail, list. Below it, the plan gives a shopping list per character: what to buy, how many, the most to pay, the price to list at and the floor to relist at. It also says how much gold to mail between characters, and adds a few labelled experimental picks. It works from 3 days of history, using the price items really sold at (the cheapest listing just before each sale) and how reliably they sell. A trap list shows routes that look profitable but fail a safety check. A self-test rebuilds the plan as of 24 hours ago, checks what actually sold, and scales its sell chances to match.
- **My listings** (on the Trade planner): filled by the addon (or add them by hand). Grouped by item and price, with what needs doing first: relist expired, cancel overpriced (over 1.75× the usual price), undercut, hold, sold. It shows days of stock listed, and the planner won't buy more of an item you already have over 3 days of stock of. Each alt keeps back gold for the relists due in the next few hours.
- **Character lookup** (API only, no page yet): `/api/character?name=first-last&part=equipment` returns a Forever character's public profile (`part` can be empty, `equipment`, `statistics`, `specializations` or `professions`). `/api/iteminfo?id=` returns an item's full stats. Both use the server's own API key.
- **My character**: type your Forever character's full name and it reads your equipped gear from Blizzard. It scores every druid-usable auction house item near your level for a cat, bear or mixed feral build, and shows the best buy for each slot within your budget (with a cheaper option when one gets most of the gain). It also lists dungeon drops that beat your gear, with prime picks from dungeons at your level, a **Coming up** list for the next 5 levels (buy ahead only at or below the 7-day average, with an alt buying and mailing it), and a watchlist of key items for later. Empty slots count as upgrades; trinkets that need a profession are left out. The dungeon list is in `web/dungeons.json`; item stats come from Blizzard and are cached in `data/itemstats.json`.
- **Characters (AltLedger addon)**: the `addon/AltLedger` folder is a small WoW addon that records every character's gold, mailbox gold and auction listings. Copy it into `_forever_InterfaceAddOns`; the dashboard reads its saved file from the game folder (set `"WowPath"` in config.json if the game is installed somewhere else). Its gold fills the Trade planner and its listings appear in My listings.
- **Runs on its own**: `install-autostart.ps1` registers a "Forever AH dashboard" logon task that runs `watch.ps1` hidden. The watcher starts the server whenever WoW Forever is running and stops it 5 minutes after the game closes (log in `data/watch.log`). It also adds "Forever AH" desktop and Start menu shortcuts that open the dashboard as its own app window, starting the server first if needed. Undo with `install-autostart.ps1 -Remove`.

- **Item search** (header): find any item to see its price, units listed and estimated sales over 24h to 60d, per house.
- **Horde** controls stay hidden until the addon sees a Horde character.

The Arbitrage, Market map, Faction exclusives and Vendor flips tabs were removed on 2026-12-09: the planner covers what they did, with budgets and the correct deposits, and Vendor flips was misled by stale vendor prices.


It needs nothing installed: Windows PowerShell compiles the server on launch.

## Start

Double-click `start.bat` (or run `powershell -ExecutionPolicy Bypass -File server.ps1`). The dashboard opens at http://localhost:8787. Leave the window open; it keeps collecting while it runs.

The first run creates `config.json` in **Demo mode** with simulated prices, so you can try it out.

## Use real data

1. Go to https://develop.battle.net/access/clients, sign in, and create a client (any name; redirect URL can be blank or `http://localhost`).
2. Copy its **Client ID** and **Client Secret** into `config.json`, and set `"Demo": false`.
3. Set `Region` (`us` or `eu`) and your ruleset and houses:

| Ruleset | `Ruleset` | Alliance | Horde | Blackwater |
|---|---|---|---|---|
| Normal | 2 | 111 | 114 | 117 |
| PvP | 1 | 110 | 113 | 116 |
| Roleplay | 3 | 119 | 120 | 121 |
| RP-PvP | 15 | 123 | 124 | 125 |

These IDs come from community testing (Blizzard hasn't documented the Forever API). If a house returns errors, check the **Setup & status** tab and the log.

4. Restart. History builds up from the first snapshot onward. Blizzard refreshes the data about once an hour, so the sales-rate and 7-day columns get meaningful after a day or two.

Keep `config.json` private: it holds your API secret.

## How the numbers work

- **Market** = average price of the cheapest 25% of units listed (what you'd really pay to buy a few).
- **Cheap qty** = units listed within 10% of the lowest price.
- **Sold/day** = estimate. Auctions that vanished between snapshots while they still had 2+ hours left, plus units bought out of a stack that's still up. Your own auctions (known from the addon) only count when the addon saw them sell, so your cancels aren't counted as sales.
- **Profit/unit** = sell price × (1 − cut) − buy price. Cuts default to 5% faction / 15% neutral (edit them in Setup & status).
- **Listing deposit**: a share of the item's vendor price, by listing length: 5 / 20 / 60% on a faction AH and 25 / 100 / 300% on the neutral AH for 2 / 8 / 24 hours (WoW Forever rates as measured by wowfah.com; minimum 1 copper). It's refunded if the item sells. The planner always uses 24-hour listings.
- Item names and vendor prices come from Blizzard's item search: Forever's data first (it has Forever's changed stats), then original Classic's (`static-classic1x`) for items Forever's index lacks. The later-era Classic data (`static-classic`) is only a last resort, and its vendor prices are ignored because they don't match the game. A few hundred brand-new Forever items (IDs ~284000–288000) aren't published in any namespace yet and show as "Item #id".
- Items with random suffixes ("of the Bear") are grouped under the base item.

Data is stored in `data/` as CSV. Every snapshot is kept for 7 days, then one per 6 hours, up to 60 days (`FullResDays`, `KeepDays`).

## Sharing with a partner (hosted copy)

A second trader on the same faction can use the planner without running anything: a copy of the dashboard is published to GitHub Pages, refreshed every hour by a GitHub Actions job that uses your Blizzard API key (stored as a repository secret, never in the code). The site is locked with a password; every data file on it is encrypted with that password, so the public URL shows nothing without it. The hosted page is titled "AH Trade Planner" and has the Trade planner, My listings and item search; the My character tab doesn't work there.

Your PC also publishes a **taken list** to the repo: what you have listed and what your current plan says to buy and sell. Your partner's planner skips those items, so the two of you never chase the same trades.

### One-time setup

1. Put this project in a **public** GitHub repository (free Pages and Actions need public). Give it a name without "WoW" or "Warcraft" in it. `config.json`, `share.json` and `data/` are gitignored, so your API secret and history stay on your PC.
2. In the repo: **Settings > Pages > Source: GitHub Actions**.
3. **Settings > Secrets and variables > Actions**, add three repository secrets:
   - `BLIZZARD_CLIENT_ID` and `BLIZZARD_CLIENT_SECRET`: the same values as in your `config.json`.
   - `SITE_PASSWORD`: the password you'll give your partner. **At least 10 characters** (the job, the seed script and the share card all refuse shorter ones); a few random words work well. The encrypted files are public, so anyone can try passwords against them offline: make it long, and anyone with it can read the site.
4. Give it a head start on history. In a PowerShell window in the project folder, set the same password for that window, then run the seed script:
   ```
   $env:SITE_PASSWORD = Read-Host 'Site password'
   powershell -ExecutionPolicy Bypass -File site\make-seed.ps1
   ```
   It writes `seed/seed.bin`: the last 30 days of history, without your own auction ids, **encrypted with the site password** like everything else the site publishes. Commit and push it. The job only uses it when it has no history of its own (see below). If you ever change `SITE_PASSWORD`, make a new seed with the new password.
5. Push. The **Hosted site** workflow runs on every push to `main`, at 17 past every hour, and from the Actions tab (**Run workflow**). The first run's summary shows the site's URL. The build stops (and leaves the previous site up) if the repository name contains "wow" or "warcraft", if the password is too short, or if no auction house could be updated in that run.
6. On the local dashboard's **Setup & status** tab, fill in the share card: the repo (`owner/name`) and the same password, and leave auto-publish on. It publishes with the GitHub account you're signed in to in GitHub Desktop on this PC (see "How the taken list works").

To try a build on your own PC first: `site\build-site.ps1 -Out _site -Repo owner/name`, then `site\export.ps1 -Out _site\d` (with `SITE_PASSWORD` set), then `site\serve-local.ps1 -Dir _site` and open http://localhost:8790.

### Where the hosted history lives

The job keeps its price history in the Actions cache between runs. Every build also publishes that history, encrypted with the site password, as `d/backup.bin` on the site itself (30 days at most, without your own auction ids). GitHub drops caches that go unused for 7 days; when the cache is gone, the next run downloads `d/backup.bin` from the live site and carries on from it. Only when neither exists (the very first run) does it use `seed/seed.bin`, and with none of the three it starts from an empty history and says so in the run's log.

A backup or seed made with an old password can't be opened after you change `SITE_PASSWORD`. That only matters when the cache is gone too: the run then fails with a message saying so, and the old site stays up. Run the workflow by hand from the Actions tab with **Start the history from scratch** ticked (or push a new `seed/seed.bin` made with the new password).

### How the taken list works

While the dashboard runs, it checks once a minute what you have on the AH (every unsold auction the AltLedger addon recorded, plus listings typed in by hand) and what your current plan buys and sells. If that changed, it encrypts the list and saves it to `shared/taken.bin` in the repo, at most every 5 minutes. A listing counts until 24 hours after it expires (time to relist); a plan line counts for 12 to 18 hours (its end is rounded up to the next 6-hour mark, so the list doesn't change every few minutes). The status line on the share card shows when it last published and any error. The share card also refuses a password shorter than 10 characters.

Each update is a **public commit** to the repo (the list itself is encrypted, but anyone can see that and when it changed). The commits are made under a generic author, "AH planner", with your GitHub account's private noreply address (`<id>+<username>@users.noreply.github.com`), not your name or email. They still show up under your GitHub account, since your account makes them.

To push, the dashboard uses the sign-in GitHub Desktop keeps in Windows Credential Manager. It reads it only at the moment it publishes and never saves, logs or shows it. That sign-in has broad access to your GitHub account (everything GitHub Desktop can do), not just this one file; a fine-grained token limited to this repository's contents would be narrower and is a possible later change.

Your partner's page checks the list every 5 minutes and treats those items as already his: the planner won't suggest buying or selling them. Under the plan it says how many items it's leaving to you and how old your list is. When your dashboard is off the list stops updating, and its entries run out on their own.

### What your partner does

1. Open the site's URL and type the password.
2. Use the Trade planner as you would locally, typing each character's gold in.
3. Optional: load his own `AltLedger.lua` (from `WTF\Account\<account>\SavedVariables\` in his game folder) on the page so it fills in his gold and his listings. The file stays in his browser; it isn't uploaded anywhere.

The data is at most about an hour old (one build per hour); **Pull now** can't fetch anything newer than the last build.

### Blizzard's terms

- The hosted copy keeps **30 days** of history at most (the job runs with `FOREVER_AH_KEEPDAYS=30`, and `seed.bin` and the site's `d/backup.bin` hold 30 days).
- The site credits Blizzard as the source of the data and says it isn't made or endorsed by Blizzard.
- No Blizzard trademarks in the site's title or the repository name: that's why it's "AH Trade Planner", and why the repo name shouldn't contain "WoW" or "Warcraft".
- Your API key stays a secret: it's only ever in `config.json` on your PC and in the repository's Actions secrets.
