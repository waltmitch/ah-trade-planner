# AltLedger

A small World of Warcraft addon that records, for every character you play:

- gold on hand
- your auction house listings, per auction house (Alliance, Horde or neutral)
- gold and items waiting in the mailbox

It saves to `WTF\Account\<account>\SavedVariables\AltLedger.lua`, which you can read with your own tools (a spreadsheet, a script, a dashboard) to see all your characters at once. It shows nothing on screen and changes nothing in the game.

## Install

Copy the `AltLedger` folder into your game's `Interface\AddOns` folder, then restart the game. If the character screen's AddOns list says it's out of date, tick **Load out of date AddOns**.

## When it updates

| What | Recorded when |
|---|---|
| Gold | you log in, whenever it changes, and when you log out |
| Auction listings | you open the auction house on that character (and after you post or cancel) |
| Mailbox | you open the mailbox |
| Gold you mail | it is sent (so it can count as "on its way" until the other character opens its mailbox) |

The game writes the file only when you log out, exit or type `/reload`.

Type `/altledger` (or `/ledger`) in chat for a summary of every character.

## Works on

Both auction house interfaces: the modern one (`C_AuctionHouse`) and the classic one (`GetAuctionItemInfo("owner")`). Which auction house you're at is worked out from the map: a capital city is your faction's house, anywhere else is neutral.

## Data format

```lua
AltLedgerDB = {
  schema = 1, addonVersion = "1.0.0", clientInterface = 11507,
  chars = {
    ["Name-Realm"] = {
      name, realm, fullName, faction, class, level,  -- fullName: "First Last" where the game is realmless
      money, moneyAt,                 -- copper, unix time
      mapID, zone, subzone, lastHouse,
      auctions = {
        ["Alliance" | "Horde" | "Neutral"] = {
          at, api = "modern" | "classic",
          list = {
            -- modern: { id, link, qty, buyout (per unit), bid, status (1 = sold), timeLeft (seconds), auctionID }
            -- classic: { id, name, link, qty, buyoutTotal (whole stack), bid, status, timeLeftCode (1-4) }
          },
        },
      },
      mail = { at, letters, total, partial, money, items = { { id, name, qty } }, paid },  -- partial: more than the 50 letters the client loads
      mailOut = { { to, money, at } },  -- gold you mailed (the last 50 sends)
    },
  },
}
```

## License

MIT. See `LICENSE`.
