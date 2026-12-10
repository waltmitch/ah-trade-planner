-- AltLedger: records each character's gold, auction house listings and mailbox,
-- so you (or a tool that reads SavedVariables) can see every character at once.
-- Data is saved to WTF\Account\<account>\SavedVariables\AltLedger.lua when you log out or /reload.

local ADDON, ns = ...
local VERSION = "1.1.0"

-- Capital cities have the faction auction house; every other auction house is a neutral (goblin) one.
-- Classic uiMapIDs: Stormwind, Orgrimmar, Ironforge, Thunder Bluff, Darnassus, Undercity.
local CAPITALS = { [1453] = true, [1454] = true, [1455] = true, [1456] = true, [1457] = true, [1458] = true }

local f = CreateFrame("Frame")
local me, char -- "Name-Realm" and its record
local currentHouse -- "Alliance" / "Horde" / "Neutral" while the auction house is open

local function now() return time() end

local function charKey()
  local name, realm = UnitFullName("player")
  realm = realm or GetRealmName() or ""
  return name .. "-" .. (realm:gsub("%s", "")), name, realm
end

local function ensure()
  AltLedgerDB = AltLedgerDB or {}
  local db = AltLedgerDB
  db.schema = 1
  db.chars = db.chars or {}
  local _, _, _, toc = GetBuildInfo()
  db.addonVersion = VERSION
  db.clientInterface = toc
  local key, name, realm = charKey()
  me = key
  db.chars[key] = db.chars[key] or {}
  char = db.chars[key]
  char.name = name
  char.realm = realm
  -- Realmless games (WoW Forever) report a two-word name as name + "realm": keep the whole name too
  local home = (GetRealmName() or ""):gsub("%s", "")
  char.fullName = (realm ~= "" and realm:gsub("%s", "") ~= home) and (name .. " " .. realm) or name
  char.faction = UnitFactionGroup("player")
  char.class = select(2, UnitClass("player"))
  char.level = UnitLevel("player")
  char.auctions = char.auctions or {}
  return char
end

local function where()
  local map = C_Map and C_Map.GetBestMapForUnit and C_Map.GetBestMapForUnit("player")
  return map, GetRealZoneText and GetRealZoneText() or nil, GetSubZoneText and GetSubZoneText() or nil
end

local function saveMoney(why)
  if not char then return end
  local m = GetMoney()
  char.debug = char.debug or {}
  char.debug["money_" .. (why or "change")] = m
  -- right after login some clients still report 0: don't let that overwrite a known amount
  if m == 0 and (char.money or 0) > 0 and (why == "login" or why == "world") then return end
  char.money = m
  char.level = UnitLevel("player") or char.level
  char.moneyAt = now()
  local map, zone, sub = where()
  char.mapID, char.zone, char.subzone = map, zone, sub
end

-- ------------------------------------------------------------------ auction house

-- Goblin towns with a neutral auction house, and capital zone names, for clients that give no map ID (English names).
local GOBLIN_TOWNS = { ["Booty Bay"] = true, ["Gadgetzan"] = true, ["Everlook"] = true }
local CAPITAL_ZONES = { ["Stormwind City"] = true, ["Ironforge"] = true, ["Darnassus"] = true,
  ["Orgrimmar"] = true, ["Thunder Bluff"] = true, ["Undercity"] = true }

local function houseHere()
  local map, zone, sub = where()
  if (sub and GOBLIN_TOWNS[sub]) or (zone and GOBLIN_TOWNS[zone]) then return "Neutral" end
  if map and CAPITALS[map] then return UnitFactionGroup("player") end
  if zone and CAPITAL_ZONES[zone] then return UnitFactionGroup("player") end
  if map then return "Neutral" end
  return UnitFactionGroup("player") -- nothing to go on: assume the faction house
end

-- modern auction house (C_AuctionHouse)
local function houseNow()
  if not currentHouse then currentHouse = houseHere() end
  char.lastHouse = currentHouse
  return currentHouse
end

local function readOwnedModern()
  if not char then return end
  houseNow()
  local list = {}
  local n = C_AuctionHouse.GetNumOwnedAuctions() or 0
  for i = 1, n do
    local a = C_AuctionHouse.GetOwnedAuctionInfo(i)
    if a and a.itemKey then
      list[#list + 1] = {
        id = a.itemKey.itemID,
        link = a.itemLink,
        qty = a.quantity or 1,
        buyout = a.buyoutAmount, -- as the API reports it (unit price for stacks on modern clients)
        bid = a.bidAmount,
        status = a.status, -- 0 active, 1 sold (gold on its way by mail)
        timeLeft = a.timeLeftSeconds, -- seconds
        auctionID = a.auctionID,
      }
    end
  end
  char.auctions[currentHouse] = { at = now(), api = "modern", list = list }
end

-- classic auction house (GetAuctionItemInfo "owner")
local function readOwnedClassic()
  if not char then return end
  houseNow()
  local list = {}
  local n = GetNumAuctionItems("owner") or 0
  for i = 1, n do
    local name, _, count, _, _, _, _, minBid, _, buyout, bidAmount, _, _, _, _, saleStatus, itemID = GetAuctionItemInfo("owner", i)
    if itemID or name then
      list[#list + 1] = {
        id = itemID,
        name = name,
        link = GetAuctionItemLink and GetAuctionItemLink("owner", i) or nil,
        qty = count or 1,
        buyoutTotal = buyout, -- the whole stack on classic clients
        bid = (bidAmount and bidAmount > 0) and bidAmount or minBid,
        status = saleStatus, -- 1 sold
        timeLeftCode = GetAuctionItemTimeLeft("owner", i), -- 1 short, 2 medium, 3 long, 4 very long
      }
    end
  end
  char.auctions[currentHouse] = { at = now(), api = "classic", list = list }
end

local function queryOwned()
  if C_AuctionHouse and C_AuctionHouse.QueryOwnedAuctions then
    local sorts = {}
    if Enum and Enum.AuctionHouseSortOrder then sorts = { { sortOrder = Enum.AuctionHouseSortOrder.Name, reverseSort = false } } end
    C_AuctionHouse.QueryOwnedAuctions(sorts)
  elseif GetOwnerAuctionItems then
    GetOwnerAuctionItems()
  end
end

-- ------------------------------------------------------------------ mailbox

local function readMail()
  if not char then return end
  -- the client loads at most 50 letters; total says how many are really there
  local n, total = GetInboxNumItems()
  n = n or 0
  total = total or n
  local money, items, sold = 0, {}, 0
  local maxAtt = ATTACHMENTS_MAX_RECEIVE or 16
  for i = 1, n do
    local _, _, sender, subject, m, cod, daysLeft, hasItem = GetInboxHeaderInfo(i)
    money = money + (m or 0)
    if subject and m and m > 0 and (cod or 0) == 0 then sold = sold + 1 end
    if hasItem then
      for j = 1, maxAtt do
        local name, itemID, _, count = GetInboxItem(i, j)
        if name or itemID then items[#items + 1] = { id = itemID, name = name, qty = count or 1 } end
      end
    end
  end
  char.mail = { at = now(), letters = n, total = total, partial = total > n, money = money, items = items, paid = sold }
end

-- Gold you mail to another character: counted as "on its way" until that character opens its mailbox.
local pendingSend
if SendMail then
  hooksecurefunc("SendMail", function(recipient)
    local m = GetSendMailMoney and GetSendMailMoney() or 0
    pendingSend = (m and m > 0) and { to = recipient, money = m } or nil
  end)
end
local function sentMail()
  if not (char and pendingSend) then return end
  char.mailOut = char.mailOut or {}
  local out = char.mailOut
  out[#out + 1] = { to = pendingSend.to, money = pendingSend.money, at = now() }
  -- keep the last 50; older ones have long since arrived
  while #out > 50 do table.remove(out, 1) end
  pendingSend = nil
end

-- ------------------------------------------------------------------ events

local function onAuctionOpen()
  currentHouse = houseHere()
  char.lastHouse = currentHouse
  queryOwned()
end

local function interactionType(name)
  return Enum and Enum.PlayerInteractionType and Enum.PlayerInteractionType[name]
end

local function note(event)
  if not char then return end
  char.debug = char.debug or {}
  char.debug.events = char.debug.events or {}
  char.debug.events[event] = now()
end

f:RegisterEvent("PLAYER_LOGIN")
f:RegisterEvent("PLAYER_ENTERING_WORLD")
f:RegisterEvent("PLAYER_MONEY")
f:RegisterEvent("MAIL_SHOW")
f:RegisterEvent("MAIL_INBOX_UPDATE")
-- these exist on only some clients; registering an unknown event raises an error, so guard each
for _, ev in ipairs({ "AUCTION_HOUSE_SHOW", "AUCTION_HOUSE_CLOSED", "OWNED_AUCTIONS_UPDATED", "AUCTION_HOUSE_AUCTION_CREATED",
  "AUCTION_CANCELED", "AUCTION_OWNED_LIST_UPDATE", "MAIL_SEND_SUCCESS", "MAIL_FAILED", "PLAYER_LEVEL_UP",
  "PLAYER_INTERACTION_MANAGER_FRAME_SHOW", "PLAYER_INTERACTION_MANAGER_FRAME_HIDE" }) do
  pcall(f.RegisterEvent, f, ev)
end

f:SetScript("OnEvent", function(_, event, arg1)
  if event == "PLAYER_LOGIN" then
    ensure()
    saveMoney("login")
    return
  end
  if not char then return end
  note(event)
  if event == "PLAYER_ENTERING_WORLD" then
    saveMoney("world")
    -- and once more when everything has settled
    if C_Timer and C_Timer.After then C_Timer.After(10, function() saveMoney("settled") end) end
  elseif event == "PLAYER_MONEY" then
    saveMoney("change")
  elseif event == "PLAYER_LEVEL_UP" then
    char.level = arg1 or UnitLevel("player")
  elseif event == "MAIL_SEND_SUCCESS" then
    sentMail()
  elseif event == "MAIL_FAILED" then
    pendingSend = nil
  elseif event == "MAIL_INBOX_UPDATE" then
    readMail()
  elseif event == "MAIL_SHOW" then
    if CheckInbox then CheckInbox() end -- the letters arrive with MAIL_INBOX_UPDATE
  elseif event == "AUCTION_HOUSE_SHOW" then
    onAuctionOpen()
  elseif event == "AUCTION_HOUSE_CLOSED" then
    currentHouse = nil
  elseif event == "PLAYER_INTERACTION_MANAGER_FRAME_SHOW" then
    -- newer clients open the auction house and mailbox through this event
    if arg1 == interactionType("Auctioneer") then onAuctionOpen()
    elseif arg1 == interactionType("MailInfo") and CheckInbox then CheckInbox() end
  elseif event == "PLAYER_INTERACTION_MANAGER_FRAME_HIDE" then
    if arg1 == interactionType("Auctioneer") then currentHouse = nil end
  elseif event == "AUCTION_HOUSE_AUCTION_CREATED" or event == "AUCTION_CANCELED" then
    if currentHouse then queryOwned() end
  elseif event == "OWNED_AUCTIONS_UPDATED" then
    readOwnedModern()
  elseif event == "AUCTION_OWNED_LIST_UPDATE" then
    readOwnedClassic()
  end
end)

-- ------------------------------------------------------------------ /altledger

local function coins(c)
  c = c or 0
  return string.format("%dg %ds %dc", math.floor(c / 10000), math.floor(c / 100) % 100, c % 100)
end

SLASH_ALTLEDGER1 = "/altledger"
SLASH_ALTLEDGER2 = "/ledger"
SlashCmdList.ALTLEDGER = function()
  if char then saveMoney("command") end
  print(string.format("AltLedger %s: the game says this character has %s right now.", VERSION, coins(GetMoney())))
  if not AltLedgerDB or not AltLedgerDB.chars then print("AltLedger: nothing recorded yet.") return end
  local total = 0
  for key, c in pairs(AltLedgerDB.chars) do
    local listed = 0
    for _, h in pairs(c.auctions or {}) do listed = listed + #(h.list or {}) end
    local mail = c.mail and c.mail.money or 0
    total = total + (c.money or 0) + mail
    print(string.format("AltLedger: %s  %s on hand, %s in mail, %d auctions", c.fullName or key, coins(c.money), coins(mail), listed))
  end
  print("AltLedger: total " .. coins(total) .. ". Saved to disk when you log out or /reload.")
end
