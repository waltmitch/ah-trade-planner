// WoW Forever Auction House tracker - collector + local web server.
// Compiled at launch by server.ps1 through Add-Type (Windows PowerShell 5.1),
// so this file must stay within C# 5: no string interpolation, no ?. operator,
// no expression-bodied members, no auto-property initializers.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace ForeverAH
{
    // ------------------------------------------------------------------ config

    public class Config
    {
        public string ClientId { get; set; }
        public string ClientSecret { get; set; }
        public string Region { get; set; }
        public string Locale { get; set; }
        public int Ruleset { get; set; }
        public int AllianceHouse { get; set; }
        public int HordeHouse { get; set; }
        public int NeutralHouse { get; set; }
        public int PollMinutes { get; set; }
        public int Port { get; set; }
        public int FullResDays { get; set; }
        public int KeepDays { get; set; }
        public bool Demo { get; set; }
        public string WowPath { get; set; }  // game folder holding WTF (optional; the usual install is found on its own)

        public Config()
        {
            Region = "us"; Locale = "en_US"; Ruleset = 2;
            AllianceHouse = 111; HordeHouse = 114; NeutralHouse = 117;
            PollMinutes = 20; Port = 8787; FullResDays = 7; KeepDays = 60; Demo = false;
        }
    }

    // ------------------------------------------------------------------ data

    // One aggregated row: one item in one house at one snapshot. Prices in copper per unit.
    public struct Point
    {
        public int Ts;          // unix seconds
        public long Min;        // cheapest buyout per unit
        public long Market;     // quantity-weighted mean of the cheapest 25% of units
        public long Median;     // quantity-weighted median per unit
        public int Qty;         // units listed with a buyout
        public int Count;       // auctions listed
        public int Cheap;       // units priced within 10% of Min
        public int Sold;        // units that vanished early since the previous snapshot (estimate)
    }

    public class ItemMeta
    {
        public int id;
        public string name;
        public string quality;
        public string cls;
        public string sub;
        public int level;
        public int reqLevel;
        public long sell;      // vendor sell price (copper)
        public string icon;
        public bool missing;   // 404 in every namespace tried
        public int v;          // lookup version; 5 = namespace recorded, search ranges fit one page
        public string ns;      // namespace the data came from (static-forever / static-classic1x / static-classic)
    }

    class PrevAuction
    {
        public int Item;
        public int Qty;
        public int TimeLeft; // 0 SHORT, 1 MEDIUM, 2 LONG, 3 VERY_LONG
    }

    // One of your own listings, as the AltLedger addon recorded it.
    class OwnAuction
    {
        public int Seen;   // unix time the ledger last showed it
        public bool Sold;  // the ledger showed it as sold (status 1) at least once
    }

    public class RawAuction
    {
        public long Id;
        public int Item;
        public long Unit;   // 0 = bid only
        public int Qty;
        public int TimeLeft;
    }

    class House
    {
        public string Key;   // a / h / n
        public string Label;
        public int Id;
        public Dictionary<int, List<Point>> Hist = new Dictionary<int, List<Point>>();
        public Dictionary<int, Point> Latest = new Dictionary<int, Point>();
        public List<int> Snaps = new List<int>();            // snapshot timestamps, ascending
        public Dictionary<long, PrevAuction> Prev = new Dictionary<long, PrevAuction>();
        public int PrevTs;
        public string LastModified;
        public string LastError;
        public DateTime LastAttempt;
        public int LastAuctionCount;
    }

    // ------------------------------------------------------------------ app

    public static class App
    {
        static Config cfg;
        static string root, dataDir, webDir;
        static House[] houses;
        static readonly object storeLock = new object();
        static readonly object itemLock = new object();
        static Dictionary<int, ItemMeta> items = new Dictionary<int, ItemMeta>();
        static Queue<int> itemQueue = new Queue<int>();
        static HashSet<int> itemQueued = new HashSet<int>();
        static HttpListener listener;
        static volatile bool running;
        static HttpClient http;
        static string token;
        static DateTime tokenExpires = DateTime.MinValue;
        static readonly List<string> log = new List<string>();
        static DateTime nextPoll = DateTime.MinValue;
        static ManualResetEvent pollNow = new ManualResetEvent(false);
        static DateTime lastCompact = DateTime.MinValue;
        static Demo demo;
        // Your own auction ids per house key (a / h / n), from the AltLedger addon, so that cancelling
        // your own listing isn't counted as a market sale. Saved in state.json; an id is dropped
        // 3 days after the ledger last showed it (no auction lasts longer than 48h).
        static readonly object ownLock = new object();
        static Dictionary<string, Dictionary<long, OwnAuction>> ownIds = new Dictionary<string, Dictionary<long, OwnAuction>>();
        const int OwnKeepSecs = 3 * 86400;
        // Export mode only: item name searches stop at this time, and with readOnlyData nothing in dataDir is rewritten.
        static DateTime fetchDeadline = DateTime.MaxValue;
        static bool readOnlyData;

        static JavaScriptSerializer NewSer()
        {
            var s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            s.RecursionLimit = 256;
            return s;
        }

        public static void Log(string msg)
        {
            string line = DateTime.Now.ToString("HH:mm:ss") + "  " + msg;
            lock (log)
            {
                log.Add(line);
                if (log.Count > 200) log.RemoveAt(0);
            }
            Console.WriteLine(line);
        }

        // ---------------------------------------------------------------- start / stop

        public static void Start(string rootDir)
        {
            root = rootDir;
            dataDir = Path.Combine(root, "data");
            webDir = Path.Combine(root, "web");
            Directory.CreateDirectory(dataDir);

            string cfgPath = Path.Combine(root, "config.json");
            if (!File.Exists(cfgPath)) throw new Exception("config.json not found. Copy config.example.json to config.json and fill it in.");
            cfg = NewSer().Deserialize<Config>(File.ReadAllText(cfgPath));
            if (!cfg.Demo && (string.IsNullOrEmpty(cfg.ClientId) || cfg.ClientId.StartsWith("YOUR") || string.IsNullOrEmpty(cfg.ClientSecret)))
                throw new Exception("config.json needs your Blizzard API ClientId and ClientSecret (or set \"Demo\": true to try it with fake data).");

            if (cfg.Demo)
            {
                // The simulator keeps no state between runs, so demo history is rebuilt fresh each launch.
                dataDir = Path.Combine(root, "data-demo");
                if (Directory.Exists(dataDir)) Directory.Delete(dataDir, true);
                Directory.CreateDirectory(dataDir);
            }

            LoadStore();

            running = true;

            if (cfg.Demo)
            {
                demo = new Demo(cfg);
                foreach (var m in demo.Items) items[m.id] = m;
                if (houses.All(h => h.Snaps.Count == 0))
                {
                    Log("Demo mode: simulating 7 days of hourly auction house history...");
                    int now = Unix(DateTime.UtcNow);
                    for (int step = 7 * 24; step >= 1; step--)
                        DemoStep(now - step * 3600);
                    Log("Demo history ready.");
                }
            }

            listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:" + cfg.Port + "/");
            listener.Start();
            new Thread(ListenLoop) { IsBackground = true, Name = "http" }.Start();
            new Thread(PollLoop) { IsBackground = true, Name = "poll" }.Start();
            if (!cfg.Demo) new Thread(ItemLoop) { IsBackground = true, Name = "items" }.Start();

            Log("Dashboard running at http://localhost:" + cfg.Port + "/" + (cfg.Demo ? "   (DEMO DATA)" : ""));

            // the shared taken list: only when share.json is filled in (demo data is never shared)
            if (!cfg.Demo)
            {
                LoadShare();
                if (ShareConfigured()) StartPublisher();
            }
        }

        // Houses, the HTTP client and everything saved in dataDir; shared by Start and RunExport.
        static void LoadStore()
        {
            houses = new House[] {
                new House { Key = "a", Label = "Alliance", Id = cfg.AllianceHouse },
                new House { Key = "h", Label = "Horde", Id = cfg.HordeHouse },
                new House { Key = "n", Label = "Blackwater (neutral)", Id = cfg.NeutralHouse }
            };

            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            var handler = new HttpClientHandler();
            handler.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            http = new HttpClient(handler);
            http.Timeout = TimeSpan.FromMinutes(3);

            LoadItems();
            foreach (var h in houses) { LoadHistory(h); LoadPrev(h); }
            LoadState();
            // older state.json files have no count: rebuild it from the last snapshot's per-item auction counts
            foreach (var h in houses) if (h.LastAuctionCount == 0 && h.Latest.Count > 0) h.LastAuctionCount = h.Latest.Values.Sum(p => p.Count);
            Compact();
        }

        public static void Stop()
        {
            running = false;
            pollNow.Set();
            shareWake.Set();
            try { if (listener != null) listener.Stop(); } catch { }
            SaveItems();
        }

        public static string Url() { return "http://localhost:" + cfg.Port + "/"; }

        static int Unix(DateTime utc) { return (int)(utc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds; }

        // ---------------------------------------------------------------- blizzard api

        static readonly object tokenLock = new object();

        static string GetToken()
        {
            lock (tokenLock) return GetTokenLocked();
        }

        static string GetTokenLocked()
        {
            if (token != null && DateTime.UtcNow < tokenExpires) return token;
            var req = new HttpRequestMessage(HttpMethod.Post, "https://oauth.battle.net/token");
            string basic = Convert.ToBase64String(Encoding.UTF8.GetBytes(cfg.ClientId + ":" + cfg.ClientSecret));
            req.Headers.Authorization = new AuthenticationHeaderValue("Basic", basic);
            req.Content = new FormUrlEncodedContent(new[] { new KeyValuePair<string, string>("grant_type", "client_credentials") });
            var resp = http.SendAsync(req).Result;
            string body = resp.Content.ReadAsStringAsync().Result;
            if (!resp.IsSuccessStatusCode) throw new Exception("Token request failed (" + (int)resp.StatusCode + "). Check ClientId/ClientSecret. " + Trim(body));
            var d = (Dictionary<string, object>)NewSer().DeserializeObject(body);
            token = (string)d["access_token"];
            int secs = Convert.ToInt32(d["expires_in"]);
            tokenExpires = DateTime.UtcNow.AddSeconds(Math.Max(60, secs - 300));
            return token;
        }

        class ApiResp { public int Status; public string Body; public string LastModified; }

        static ApiResp ApiGet(string path, string ns)
        {
            string url = "https://" + cfg.Region + ".api.blizzard.com" + path + (path.Contains("?") ? "&" : "?")
                + "namespace=" + ns + "&locale=" + cfg.Locale;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", GetToken());
                var resp = http.SendAsync(req).Result;
                var r = new ApiResp();
                r.Status = (int)resp.StatusCode;
                if (resp.Content.Headers.LastModified.HasValue) r.LastModified = resp.Content.Headers.LastModified.Value.ToString("r");
                r.Body = resp.Content.ReadAsStringAsync().Result;
                if (r.Status == 401) { token = null; continue; }
                if (r.Status == 429 || r.Status >= 500) { Thread.Sleep(1500 * (attempt + 1)); continue; }
                return r;
            }
            throw new Exception("Blizzard API kept failing for " + path);
        }

        static string Trim(string s) { if (s == null) return ""; return s.Length > 300 ? s.Substring(0, 300) : s; }

        static int TimeLeftCode(object o)
        {
            string s = o as string;
            if (s == "SHORT") return 0;
            if (s == "MEDIUM") return 1;
            if (s == "LONG") return 2;
            return 3;
        }

        static long L(object o) { return o == null ? 0 : Convert.ToInt64(o, CultureInfo.InvariantCulture); }

        static void ParseAuctions(object arr, List<RawAuction> outList, bool commodity)
        {
            var list = arr as object[];
            if (list == null) { var al = arr as System.Collections.ArrayList; if (al != null) list = al.ToArray(); }
            if (list == null) return;
            foreach (var o in list)
            {
                var a = o as Dictionary<string, object>;
                if (a == null) continue;
                var it = a.ContainsKey("item") ? a["item"] as Dictionary<string, object> : null;
                if (it == null || !it.ContainsKey("id")) continue;
                var r = new RawAuction();
                r.Id = a.ContainsKey("id") ? L(a["id"]) : 0;
                r.Item = (int)L(it["id"]);
                r.Qty = a.ContainsKey("quantity") ? (int)Math.Max(1, L(a["quantity"])) : 1;
                if (a.ContainsKey("unit_price")) r.Unit = L(a["unit_price"]);
                else if (a.ContainsKey("buyout")) r.Unit = L(a["buyout"]) / r.Qty;
                else r.Unit = 0;
                r.TimeLeft = TimeLeftCode(a.ContainsKey("time_left") ? a["time_left"] : null);
                if (commodity) r.Id = -Math.Abs(r.Id) - 1; // keep commodity ids from colliding with item auction ids
                outList.Add(r);
            }
        }

        // ---------------------------------------------------------------- polling

        static void PollLoop()
        {
            Thread.Sleep(1500);
            while (running)
            {
                try { PollOnce(); }
                catch (Exception ex) { Log("Poll error: " + Inner(ex)); }
                if (DateTime.UtcNow - lastCompact > TimeSpan.FromHours(24)) { try { Compact(); } catch (Exception ex) { Log("Compact error: " + Inner(ex)); } }
                nextPoll = DateTime.UtcNow.AddMinutes(Math.Max(5, cfg.PollMinutes));
                pollNow.Reset();
                pollNow.WaitOne(TimeSpan.FromMinutes(Math.Max(5, cfg.PollMinutes)));
            }
        }

        static string Inner(Exception ex)
        {
            while (ex.InnerException != null) ex = ex.InnerException;
            return ex.Message;
        }

        static void PollOnce()
        {
            if (cfg.Demo) { DemoStep(Unix(DateTime.UtcNow)); return; }
            string ns = "dynamic-forever-" + cfg.Region;
            foreach (var h in houses)
            {
                h.LastAttempt = DateTime.UtcNow;
                try
                {
                    string basePath = "/data/wow/ruleset/" + cfg.Ruleset + "/auctions/" + h.Id;
                    var r = ApiGet(basePath, ns);
                    if (r.Status != 200) { h.LastError = "HTTP " + r.Status + " for house " + h.Id + ": " + Trim(r.Body); Log(h.Label + ": " + h.LastError); continue; }
                    if (r.LastModified != null && r.LastModified == h.LastModified) { h.LastError = null; Log(h.Label + ": no new snapshot yet (" + r.LastModified + ")"); continue; }

                    var raw = new List<RawAuction>();
                    var d = (Dictionary<string, object>)NewSer().DeserializeObject(r.Body);
                    if (d.ContainsKey("auctions")) ParseAuctions(d["auctions"], raw, false);
                    bool inlineCommodities = d.ContainsKey("commodities") && d["commodities"] is object[];
                    if (inlineCommodities) ParseAuctions(d["commodities"], raw, true);
                    d = null; r.Body = null;

                    // Commodity endpoint (stackables). Not every house has data; tolerate 404.
                    if (!inlineCommodities) try
                    {
                        var c = ApiGet(basePath + "/commodities", ns);
                        if (c.Status == 200)
                        {
                            var cd = (Dictionary<string, object>)NewSer().DeserializeObject(c.Body);
                            if (cd.ContainsKey("auctions")) ParseAuctions(cd["auctions"], raw, true);
                            else if (cd.ContainsKey("commodities")) ParseAuctions(cd["commodities"], raw, true);
                        }
                    }
                    catch (Exception ex) { Log(h.Label + ": commodities skipped (" + Inner(ex) + ")"); }

                    int ts = Unix(DateTime.UtcNow);
                    DateTime lm;
                    if (r.LastModified != null && DateTime.TryParse(r.LastModified, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out lm)) ts = Unix(lm);

                    // History must stay in ascending time order: skip a snapshot that isn't newer
                    // (a lagging API node, or one already stored before a restart).
                    int lastTs;
                    lock (storeLock) lastTs = h.Snaps.Count > 0 ? h.Snaps[h.Snaps.Count - 1] : 0;
                    if (ts <= lastTs) { h.LastError = null; h.LastModified = r.LastModified; SaveState(); Log(h.Label + ": snapshot " + r.LastModified + " is not newer than the stored one, skipped"); continue; }

                    Ingest(h, raw, ts);
                    h.LastModified = r.LastModified;
                    h.LastError = null;
                    SaveState();
                    Log(h.Label + ": " + raw.Count + " auctions, " + h.Latest.Count + " distinct items");
                }
                catch (Exception ex)
                {
                    h.LastError = Inner(ex);
                    Log(h.Label + ": " + h.LastError);
                }
            }
        }

        // Aggregates one snapshot and appends it to history.
        static void Ingest(House h, List<RawAuction> raw, int ts)
        {
            // Estimated sales: auctions present last time, gone now, that could not have expired yet,
            // plus units bought out of commodity listings that are still up.
            var sold = new Dictionary<int, int>();
            if (!cfg.Demo) RefreshOwnIds();
            int gap = ts - h.PrevTs;
            if (h.Prev.Count > 0 && gap > 0 && gap <= 12 * 3600)
            {
                int minLeft = gap <= 2 * 3600 ? 2 : 3; // LONG (2-12h) safe for <=2h gaps, VERY_LONG (12-48h) for <=12h
                var curQty = new Dictionary<long, int>();
                foreach (var a in raw) curQty[a.Id] = a.Qty;
                // your own listings (id -> the ledger saw it sold), copied so the lock isn't held for the loop
                var own = new Dictionary<long, bool>();
                lock (ownLock)
                {
                    Dictionary<long, OwnAuction> oh;
                    if (ownIds.TryGetValue(h.Key, out oh))
                        foreach (var o in oh) own[o.Key] = o.Value.Sold;
                }
                foreach (var kv in h.Prev)
                {
                    int s;
                    int cq;
                    if (curQty.TryGetValue(kv.Key, out cq))
                    {
                        // a commodity listing that shrank: units were bought (a partial drop can't be an expiry)
                        if (kv.Key < 0 && cq < kv.Value.Qty)
                        {
                            sold.TryGetValue(kv.Value.Item, out s);
                            sold[kv.Value.Item] = s + (kv.Value.Qty - cq);
                        }
                        continue;
                    }
                    if (kv.Value.TimeLeft < minLeft) continue;
                    // your own listing vanished: a sale only if the ledger saw it sold, otherwise you cancelled it
                    bool ownSold;
                    if (own.TryGetValue(kv.Key, out ownSold) && !ownSold) continue;
                    sold.TryGetValue(kv.Value.Item, out s);
                    sold[kv.Value.Item] = s + kv.Value.Qty;
                }
            }

            var byItem = new Dictionary<int, List<RawAuction>>();
            foreach (var a in raw)
            {
                List<RawAuction> l;
                if (!byItem.TryGetValue(a.Item, out l)) { l = new List<RawAuction>(); byItem[a.Item] = l; }
                l.Add(a);
            }

            var latest = new Dictionary<int, Point>();
            foreach (var kv in byItem)
            {
                var priced = kv.Value.Where(x => x.Unit > 0).OrderBy(x => x.Unit).ToList();
                var p = new Point();
                p.Ts = ts;
                p.Count = kv.Value.Count;
                int s; sold.TryGetValue(kv.Key, out s); p.Sold = s;
                if (priced.Count > 0)
                {
                    long total = 0; foreach (var x in priced) total += x.Qty;
                    p.Qty = (int)Math.Min(int.MaxValue, total);
                    p.Min = priced[0].Unit;
                    // market: weighted mean of cheapest 25% of units (at least 1 unit)
                    long take = Math.Max(1, (long)Math.Ceiling(total * 0.25));
                    long got = 0; double sum = 0;
                    foreach (var x in priced)
                    {
                        long q = Math.Min(x.Qty, take - got);
                        sum += (double)q * x.Unit; got += q;
                        if (got >= take) break;
                    }
                    p.Market = (long)Math.Round(sum / got);
                    long half = (total + 1) / 2, acc = 0;
                    foreach (var x in priced) { acc += x.Qty; if (acc >= half) { p.Median = x.Unit; break; } }
                    long cheapCap = (long)(p.Min * 1.10);
                    long cheap = 0; foreach (var x in priced) { if (x.Unit <= cheapCap) cheap += x.Qty; else break; }
                    p.Cheap = (int)Math.Min(int.MaxValue, cheap);
                }
                latest[kv.Key] = p;
            }
            // Items that sold out completely still deserve their sold count.
            foreach (var kv in sold)
                if (!latest.ContainsKey(kv.Key)) latest[kv.Key] = new Point { Ts = ts, Sold = kv.Value };

            var sb = new StringBuilder();
            lock (storeLock)
            {
                foreach (var kv in latest)
                {
                    List<Point> l;
                    if (!h.Hist.TryGetValue(kv.Key, out l)) { l = new List<Point>(); h.Hist[kv.Key] = l; }
                    l.Add(kv.Value);
                    var p = kv.Value;
                    sb.Append(p.Ts).Append(',').Append(kv.Key).Append(',').Append(p.Min).Append(',').Append(p.Market).Append(',')
                      .Append(p.Median).Append(',').Append(p.Qty).Append(',').Append(p.Count).Append(',').Append(p.Cheap).Append(',').Append(p.Sold).Append('\n');
                }
                h.Latest = latest;
                h.Snaps.Add(ts);
                h.Prev = new Dictionary<long, PrevAuction>();
                foreach (var a in raw) h.Prev[a.Id] = new PrevAuction { Item = a.Item, Qty = a.Qty, TimeLeft = a.TimeLeft };
                h.PrevTs = ts;
                h.LastAuctionCount = raw.Count;
            }
            File.AppendAllText(HistPath(h), sb.ToString());
            SavePrev(h);
            if (!cfg.Demo) foreach (var id in latest.Keys) QueueItem(id);
        }

        // Adds every auction id the AltLedger addon has recorded to ownIds (add-only; a sold flag sticks once seen),
        // then drops ids the ledger hasn't shown for OwnKeepSecs.
        static void RefreshOwnIds()
        {
            var found = new List<KeyValuePair<string, KeyValuePair<long, OwnAuction>>>();
            int now = Unix(DateTime.UtcNow);
            try
            {
                var led = Ledger() as Dictionary<string, object>;
                var chars = led != null && led.ContainsKey("chars") ? led["chars"] as Dictionary<string, object> : null;
                if (chars != null)
                    foreach (var ckv in chars)
                    {
                        var c = ckv.Value as Dictionary<string, object>;
                        var aucs = c != null && c.ContainsKey("auctions") ? c["auctions"] as Dictionary<string, object> : null;
                        if (aucs == null) continue;
                        foreach (var akv in aucs)
                        {
                            string hk = akv.Key == "Alliance" ? "a" : akv.Key == "Horde" ? "h" : akv.Key == "Neutral" ? "n" : null;
                            var block = akv.Value as Dictionary<string, object>;
                            if (hk == null || block == null || !block.ContainsKey("list")) continue;
                            int seen = now;
                            try { if (block.ContainsKey("at")) seen = (int)Math.Min(now, L(block["at"])); } catch { }
                            if (seen < now - OwnKeepSecs) continue;
                            IEnumerable<object> list = block["list"] as List<object>;
                            if (list == null)
                            {
                                var ld = block["list"] as Dictionary<string, object>;
                                list = ld != null ? (IEnumerable<object>)ld.Values : new object[0];
                            }
                            foreach (var e in list)
                            {
                                var a = e as Dictionary<string, object>;
                                if (a == null || !a.ContainsKey("auctionID")) continue;
                                long id;
                                bool isSold;
                                try
                                {
                                    id = L(a["auctionID"]);
                                    isSold = a.ContainsKey("status") && L(a["status"]) == 1;
                                }
                                catch { continue; }
                                if (id <= 0) continue;
                                var oa = new OwnAuction { Seen = seen, Sold = isSold };
                                found.Add(new KeyValuePair<string, KeyValuePair<long, OwnAuction>>(hk, new KeyValuePair<long, OwnAuction>(id, oa)));
                                // the same id as it would appear among commodities (see ParseAuctions)
                                found.Add(new KeyValuePair<string, KeyValuePair<long, OwnAuction>>(hk, new KeyValuePair<long, OwnAuction>(-id - 1, oa)));
                            }
                        }
                    }
            }
            catch (Exception ex) { Log("Ledger: own auctions not read (" + Inner(ex) + ")"); }

            lock (ownLock)
            {
                foreach (var f in found)
                {
                    Dictionary<long, OwnAuction> oh;
                    if (!ownIds.TryGetValue(f.Key, out oh)) { oh = new Dictionary<long, OwnAuction>(); ownIds[f.Key] = oh; }
                    OwnAuction cur;
                    if (oh.TryGetValue(f.Value.Key, out cur))
                    {
                        cur.Seen = Math.Max(cur.Seen, f.Value.Value.Seen);
                        cur.Sold = cur.Sold || f.Value.Value.Sold;
                    }
                    else oh[f.Value.Key] = new OwnAuction { Seen = f.Value.Value.Seen, Sold = f.Value.Value.Sold };
                }
                foreach (var oh in ownIds.Values)
                {
                    var old = oh.Where(x => x.Value.Seen < now - OwnKeepSecs).Select(x => x.Key).ToList();
                    foreach (var id in old) oh.Remove(id);
                }
            }
        }

        // ---------------------------------------------------------------- demo

        static void DemoStep(int ts)
        {
            foreach (var h in houses)
            {
                var raw = demo.Step(h.Key, ts);
                Ingest(h, raw, ts);
                h.LastModified = "demo";
            }
        }

        // ---------------------------------------------------------------- item metadata

        static void QueueItem(int id)
        {
            lock (itemLock)
            {
                if (items.ContainsKey(id) || itemQueued.Contains(id)) return;
                itemQueued.Add(id);
                itemQueue.Enqueue(id);
            }
        }

        static Dictionary<int, string> oldIcons = new Dictionary<int, string>();
        static Queue<int> iconQueue = new Queue<int>();
        static int itemsDirty;

        // The Forever search index covers every item, with Forever's own stats. Its per-item
        // endpoint only answers for items Forever changed, so single lookups fall back to Classic.
        static string[] ItemNamespaces()
        {
            return new[] { "static-forever-" + cfg.Region, "static-classic1x-" + cfg.Region, "static-classic-" + cfg.Region };
        }

        static void ItemLoop()
        {
            lock (itemLock)
            {
                foreach (var h in houses) foreach (var id in h.Latest.Keys) if (!items.ContainsKey(id) && itemQueued.Add(id)) itemQueue.Enqueue(id);
                foreach (var m in items.Values) if (m.icon == null && !m.missing) iconQueue.Enqueue(m.id);
            }
            for (int t = 0; t < 4; t++) new Thread(IconLoop) { IsBackground = true, Name = "icons" + t }.Start();
            DateTime lastSave = DateTime.UtcNow;
            while (running)
            {
                List<int> batch;
                lock (itemLock) { batch = itemQueue.Distinct().ToList(); itemQueue.Clear(); }
                if (batch.Count == 0)
                {
                    if (itemsDirty > 0 && (DateTime.UtcNow - lastSave).TotalSeconds > 20)
                    {
                        Interlocked.Exchange(ref itemsDirty, 0);
                        SaveItems();
                        lastSave = DateTime.UtcNow;
                    }
                    Thread.Sleep(2000);
                    continue;
                }
                try
                {
                    // Forever first so its changed stats win; Classic fills the items Forever's index lacks.
                    var left = batch;
                    var parts = new List<string>();
                    foreach (var ns in ItemNamespaces())
                    {
                        if (left.Count == 0 || !running) break;
                        var found = SearchItems(left, ns);
                        parts.Add(found.Count + " from " + ns);
                        left = left.Where(id => !found.Contains(id)).ToList();
                    }
                    Log("Item names: " + string.Join(", ", parts) + (left.Count > 0 ? "; looking up " + left.Count + " one by one" : ""));
                    foreach (var id in left) { if (!running) break; LookupItem(id); Thread.Sleep(30); }
                    Interlocked.Exchange(ref itemsDirty, 0);
                    SaveItems();
                    lastSave = DateTime.UtcNow;
                }
                catch (Exception ex)
                {
                    Log("Item names: " + Inner(ex));
                    lock (itemLock) foreach (var id in batch) if (!items.ContainsKey(id)) itemQueue.Enqueue(id);
                    Thread.Sleep(10000);
                }
            }
        }

        static HashSet<int> SearchItems(List<int> ids, string ns)
        {
            var want = new HashSet<int>(ids);
            var found = new HashSet<int>();
            var sorted = ids.OrderBy(x => x).ToList();
            int i = 0;
            while (i < sorted.Count && running && DateTime.UtcNow < fetchDeadline)
            {
                int lo = sorted[i], j = i;
                // Blizzard's search returns at most 1,000 results and then reports a single page,
                // so a range must never hold more than 1,000 ids or the rest are silently dropped.
                while (j + 1 < sorted.Count && sorted[j + 1] - lo < 1000) j++;
                int hi = sorted[j];
                for (int page = 1; page <= 20; page++)
                {
                    var r = ApiGet("/data/wow/search/item?id=%5B" + lo + "," + hi + "%5D&orderby=id&_pageSize=1000&_page=" + page, ns);
                    if (r.Status != 200) throw new Exception("item search " + lo + "-" + hi + " returned HTTP " + r.Status + " " + Trim(r.Body));
                    var d = (Dictionary<string, object>)NewSer().DeserializeObject(r.Body);
                    var results = d.ContainsKey("results") ? d["results"] as object[] : null;
                    if (results != null)
                        foreach (var o in results)
                        {
                            var rd = o as Dictionary<string, object>;
                            var data = rd != null && rd.ContainsKey("data") ? rd["data"] as Dictionary<string, object> : null;
                            if (data == null || !data.ContainsKey("id")) continue;
                            int id = (int)L(data["id"]);
                            if (!want.Contains(id) || !found.Add(id)) continue;
                            StoreItem(ParseItem(id, data, ns));
                        }
                    int pageCount = d.ContainsKey("pageCount") ? (int)L(d["pageCount"]) : 1;
                    if (page >= pageCount) break;
                }
                i = j + 1;
            }
            return found;
        }

        static void LookupItem(int id)
        {
            try
            {
                foreach (var ns in ItemNamespaces())
                {
                    var r = ApiGet("/data/wow/item/" + id, ns);
                    if (r.Status == 404) continue;
                    if (r.Status != 200) throw new Exception("HTTP " + r.Status);
                    StoreItem(ParseItem(id, (Dictionary<string, object>)NewSer().DeserializeObject(r.Body), ns));
                    return;
                }
                StoreItem(new ItemMeta { id = id, v = 5, missing = true });
            }
            catch (Exception ex)
            {
                Log("Item " + id + ": " + Inner(ex));
                Thread.Sleep(2000);
                lock (itemLock) itemQueue.Enqueue(id);
            }
        }

        static ItemMeta ParseItem(int id, Dictionary<string, object> d, string ns)
        {
            var m = new ItemMeta { id = id, v = 5, ns = ns };
            m.name = Loc(d, "name");
            m.quality = SubName(d, "quality", "type");
            m.cls = SubLoc(d, "item_class");
            m.sub = SubLoc(d, "item_subclass");
            m.level = (int)(d.ContainsKey("level") ? L(d["level"]) : 0);
            m.reqLevel = (int)(d.ContainsKey("required_level") ? L(d["required_level"]) : 0);
            m.sell = d.ContainsKey("sell_price") ? L(d["sell_price"]) : 0;
            return m;
        }

        // Only trust vendor prices from the Forever or original-Classic data. The later-era Classic
        // data ("static-classic") has rebalanced prices: Skeletal Gauntlets 9s 68c there, 2s 78c in game.
        static long VendorPrice(ItemMeta m)
        {
            if (m.ns != null && m.ns.StartsWith("static-classic-")) return 0;
            return m.sell;
        }

        static void StoreItem(ItemMeta m)
        {
            lock (itemLock)
            {
                string old;
                if (m.icon == null && oldIcons.TryGetValue(m.id, out old)) m.icon = old;
                items[m.id] = m;
                itemQueued.Remove(m.id);
                if (m.icon == null && !m.missing) iconQueue.Enqueue(m.id);
            }
            Interlocked.Increment(ref itemsDirty);
        }

        static void IconLoop()
        {
            var nss = ItemNamespaces();
            while (running)
            {
                int id = 0;
                lock (itemLock) if (iconQueue.Count > 0) id = iconQueue.Dequeue();
                if (id == 0) { Thread.Sleep(2000); continue; }
                try
                {
                    string icon = FetchIcon(id, nss);
                    lock (itemLock) { ItemMeta m; if (items.TryGetValue(id, out m)) m.icon = icon; }
                    Interlocked.Increment(ref itemsDirty);
                }
                catch (Exception)
                {
                    Thread.Sleep(3000);
                    lock (itemLock) iconQueue.Enqueue(id);
                }
                Thread.Sleep(25);
            }
        }

        // An item's icon name from Blizzard's media API; "" = no icon anywhere, don't ask again.
        static string FetchIcon(int id, string[] nss)
        {
            string icon = "";
            foreach (var ns in nss)
            {
                var r = ApiGet("/data/wow/media/item/" + id, ns);
                if (r.Status == 404) continue;
                if (r.Status != 200) throw new Exception("HTTP " + r.Status);
                var md = (Dictionary<string, object>)NewSer().DeserializeObject(r.Body);
                var assets = md.ContainsKey("assets") ? md["assets"] as object[] : null;
                if (assets != null)
                    foreach (var a in assets)
                    {
                        var ad = a as Dictionary<string, object>;
                        if (ad != null && Str(ad, "key") == "icon") icon = Str(ad, "value") ?? "";
                    }
                break;
            }
            return icon;
        }

        static string LocVal(object o)
        {
            var s = o as string;
            if (s != null) return s;
            var d = o as Dictionary<string, object>;
            if (d == null) return null;
            object v;
            if (d.TryGetValue(cfg.Locale, out v) && v is string) return (string)v;
            if (d.TryGetValue("en_US", out v) && v is string) return (string)v;
            foreach (var kv in d) if (kv.Value is string) return (string)kv.Value;
            return null;
        }

        static string Loc(Dictionary<string, object> d, string k) { return d.ContainsKey(k) ? LocVal(d[k]) : null; }

        static string SubLoc(Dictionary<string, object> d, string k)
        {
            var s = d.ContainsKey(k) ? d[k] as Dictionary<string, object> : null;
            return s == null ? null : Loc(s, "name");
        }

        static string Str(Dictionary<string, object> d, string k) { return d.ContainsKey(k) ? d[k] as string : null; }

        static string SubName(Dictionary<string, object> d, string k, string inner)
        {
            if (!d.ContainsKey(k)) return null;
            var s = d[k] as Dictionary<string, object>;
            if (s == null) return null;
            return Str(s, inner);
        }

        static void LoadItems()
        {
            string p = Path.Combine(dataDir, "items.json");
            if (!File.Exists(p)) return;
            try
            {
                var list = NewSer().Deserialize<List<ItemMeta>>(File.ReadAllText(p));
                // Entries from before v5 get fetched again (keeping their icons): some came from the
                // later-era Classic data, whose vendor prices and stats don't match Forever's.
                foreach (var m in list)
                {
                    if (m.v >= 5) items[m.id] = m;
                    else if (!string.IsNullOrEmpty(m.icon)) oldIcons[m.id] = m.icon;
                }
            }
            catch (Exception ex) { Log("items.json unreadable, refetching: " + ex.Message); }
        }

        static void SaveItems()
        {
            if (cfg == null || cfg.Demo) return;
            List<ItemMeta> list;
            lock (itemLock) list = items.Values.ToList();
            string p = Path.Combine(dataDir, "items.json");
            File.WriteAllText(p + ".tmp", NewSer().Serialize(list));
            if (File.Exists(p)) File.Delete(p);
            File.Move(p + ".tmp", p);
        }

        // ---------------------------------------------------------------- persistence

        static string HistPath(House h) { return Path.Combine(dataDir, "history_" + h.Id + ".csv"); }
        static string PrevPath(House h) { return Path.Combine(dataDir, "prev_" + h.Id + ".csv"); }

        static void LoadHistory(House h)
        {
            string p = HistPath(h);
            if (!File.Exists(p)) return;
            var snaps = new SortedSet<int>();
            foreach (var line in File.ReadLines(p))
            {
                var f = line.Split(',');
                if (f.Length < 9) continue;
                var pt = new Point();
                int item;
                if (!int.TryParse(f[0], out pt.Ts) || !int.TryParse(f[1], out item)) continue;
                long.TryParse(f[2], out pt.Min); long.TryParse(f[3], out pt.Market); long.TryParse(f[4], out pt.Median);
                int.TryParse(f[5], out pt.Qty); int.TryParse(f[6], out pt.Count); int.TryParse(f[7], out pt.Cheap); int.TryParse(f[8], out pt.Sold);
                List<Point> l;
                if (!h.Hist.TryGetValue(item, out l)) { l = new List<Point>(); h.Hist[item] = l; }
                l.Add(pt);
                snaps.Add(pt.Ts);
            }
            h.Snaps = snaps.ToList();
            if (h.Snaps.Count > 0)
            {
                int last = h.Snaps[h.Snaps.Count - 1];
                foreach (var kv in h.Hist)
                {
                    var lp = kv.Value[kv.Value.Count - 1];
                    if (lp.Ts == last) h.Latest[kv.Key] = lp;
                }
            }
        }

        static void SavePrev(House h)
        {
            var sb = new StringBuilder();
            sb.Append(h.PrevTs).Append('\n');
            foreach (var kv in h.Prev) sb.Append(kv.Key).Append(',').Append(kv.Value.Item).Append(',').Append(kv.Value.Qty).Append(',').Append(kv.Value.TimeLeft).Append('\n');
            File.WriteAllText(PrevPath(h), sb.ToString());
        }

        static void LoadPrev(House h)
        {
            string p = PrevPath(h);
            if (!File.Exists(p)) return;
            bool first = true;
            foreach (var line in File.ReadLines(p))
            {
                if (first) { int.TryParse(line, out h.PrevTs); first = false; continue; }
                var f = line.Split(',');
                if (f.Length < 4) continue;
                long id; int item, qty, tl;
                if (long.TryParse(f[0], out id) && int.TryParse(f[1], out item) && int.TryParse(f[2], out qty) && int.TryParse(f[3], out tl))
                    h.Prev[id] = new PrevAuction { Item = item, Qty = qty, TimeLeft = tl };
            }
        }

        static void LoadState()
        {
            string p = Path.Combine(dataDir, "state.json");
            if (!File.Exists(p)) return;
            try
            {
                var d = NewSer().Deserialize<Dictionary<string, string>>(File.ReadAllText(p));
                foreach (var h in houses)
                {
                    string v; int n;
                    if (d.TryGetValue(h.Id.ToString(), out v)) h.LastModified = v;
                    // auction count of the last snapshot, so status isn't 0 until the next pull
                    if (d.TryGetValue(h.Id + ".auctions", out v) && int.TryParse(v, out n)) h.LastAuctionCount = n;
                    // your own auction ids: "id:seen:sold;..." (sold is 1 or 0)
                    if (d.TryGetValue(h.Id + ".own", out v) && !string.IsNullOrEmpty(v))
                    {
                        var oh = new Dictionary<long, OwnAuction>();
                        foreach (var part in v.Split(';'))
                        {
                            var f = part.Split(':');
                            long id; int seen;
                            if (f.Length < 3 || !long.TryParse(f[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out id)
                                || !int.TryParse(f[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out seen)) continue;
                            oh[id] = new OwnAuction { Seen = seen, Sold = f[2] == "1" };
                        }
                        lock (ownLock) ownIds[h.Key] = oh;
                    }
                }
            }
            catch { }
        }

        static void SaveState()
        {
            var d = new Dictionary<string, string>();
            foreach (var h in houses)
            {
                d[h.Id.ToString()] = h.LastModified;
                d[h.Id + ".auctions"] = h.LastAuctionCount.ToString(CultureInfo.InvariantCulture);
                lock (ownLock)
                {
                    Dictionary<long, OwnAuction> oh;
                    if (ownIds.TryGetValue(h.Key, out oh) && oh.Count > 0)
                    {
                        var sb = new StringBuilder();
                        foreach (var o in oh)
                        {
                            if (sb.Length > 0) sb.Append(';');
                            sb.Append(o.Key.ToString(CultureInfo.InvariantCulture)).Append(':')
                              .Append(o.Value.Seen.ToString(CultureInfo.InvariantCulture)).Append(':').Append(o.Value.Sold ? '1' : '0');
                        }
                        d[h.Id + ".own"] = sb.ToString();
                    }
                }
            }
            File.WriteAllText(Path.Combine(dataDir, "state.json"), NewSer().Serialize(d));
        }

        // Keeps every snapshot for FullResDays, then one point per 6 hours (sales summed), drops after KeepDays.
        static void Compact()
        {
            lastCompact = DateTime.UtcNow;
            int now = Unix(DateTime.UtcNow);
            int fullCut = now - cfg.FullResDays * 86400;
            int dropCut = now - cfg.KeepDays * 86400;
            foreach (var h in houses)
            {
                bool changed = false;
                lock (storeLock)
                {
                    var keys = h.Hist.Keys.ToList();
                    foreach (var k in keys)
                    {
                        var src = h.Hist[k];
                        if (src.Count == 0 || src[0].Ts >= fullCut) continue;
                        var dst = new List<Point>();
                        int bucket = int.MinValue; int pendingSold = 0;
                        foreach (var p in src)
                        {
                            if (p.Ts < dropCut) { changed = true; continue; }
                            if (p.Ts >= fullCut) { dst.Add(p); continue; }
                            int b = p.Ts / 21600;
                            if (b == bucket && dst.Count > 0)
                            {
                                var last = dst[dst.Count - 1];
                                pendingSold = last.Sold + p.Sold;
                                var np = p; np.Sold = pendingSold;
                                dst[dst.Count - 1] = np;
                                changed = true;
                            }
                            else { dst.Add(p); bucket = b; }
                        }
                        if (dst.Count == 0) h.Hist.Remove(k); else h.Hist[k] = dst;
                    }
                    if (!changed) continue;
                    var snaps = new SortedSet<int>();
                    var sb = new StringBuilder();
                    foreach (var kv in h.Hist)
                        foreach (var p in kv.Value)
                        {
                            snaps.Add(p.Ts);
                            sb.Append(p.Ts).Append(',').Append(kv.Key).Append(',').Append(p.Min).Append(',').Append(p.Market).Append(',')
                              .Append(p.Median).Append(',').Append(p.Qty).Append(',').Append(p.Count).Append(',').Append(p.Cheap).Append(',').Append(p.Sold).Append('\n');
                        }
                    h.Snaps = snaps.ToList();
                    if (!readOnlyData)
                    {
                        File.WriteAllText(HistPath(h) + ".tmp", sb.ToString());
                        File.Delete(HistPath(h));
                        File.Move(HistPath(h) + ".tmp", HistPath(h));
                    }
                }
                Log(h.Label + ": history compacted");
            }
        }

        // ---------------------------------------------------------------- http

        static void ListenLoop()
        {
            while (running)
            {
                HttpListenerContext ctx;
                try { ctx = listener.GetContext(); }
                catch { if (!running) return; continue; }
                ThreadPool.QueueUserWorkItem(_ => Handle(ctx));
            }
        }

        static void Handle(HttpListenerContext ctx)
        {
            try
            {
                string path = ctx.Request.Url.AbsolutePath;
                if (path == "/api/status") Json(ctx, Status());
                else if (path == "/api/market") Json(ctx, Market());
                else if (path == "/api/item") Json(ctx, ItemDetail(ctx.Request.QueryString["id"], ctx.Request.QueryString["days"]));
                else if (path == "/api/stats") Json(ctx, Stats(ctx.Request.QueryString["hours"], ctx.Request.QueryString["asOf"]));
                else if (path == "/api/outcomes") Json(ctx, Outcomes(ctx.Request.QueryString["ids"], ctx.Request.QueryString["from"], ctx.Request.QueryString["to"]));
                else if (path == "/api/itemstats") Json(ctx, ItemStats(ctx.Request.QueryString["ids"]));
                else if (path == "/api/iteminfo") Json(ctx, ItemInfo(ctx.Request.QueryString["id"]));
                else if (path == "/api/ledger") Json(ctx, Ledger());
                else if (path == "/api/character") Json(ctx, Character(ctx.Request.QueryString["name"], ctx.Request.QueryString["part"]));
                else if (path == "/api/refresh" && ctx.Request.HttpMethod == "POST") { pollNow.Set(); Json(ctx, new Dictionary<string, object> { { "ok", true } }); }
                else if (path == "/api/share" || path == "/api/taken") HandleShare(ctx, path);
                else ServeFile(ctx, path);
            }
            catch (Exception ex)
            {
                try
                {
                    ctx.Response.StatusCode = 500;
                    Json(ctx, new Dictionary<string, object> { { "error", Inner(ex) } });
                }
                catch { }
            }
        }

        // ---------------------------------------------------------------- item stats (for gear upgrades)

        static readonly Dictionary<int, Dictionary<string, object>> statsCache = new Dictionary<int, Dictionary<string, object>>();
        static readonly object statsLock = new object();
        static bool statsLoaded;

        static string StatsPath() { return Path.Combine(dataDir, "itemstats.json"); }

        static void LoadStatsCache()
        {
            if (statsLoaded) return;
            statsLoaded = true;
            string p = StatsPath();
            if (!File.Exists(p)) return;
            try
            {
                var list = NewSer().Deserialize<List<Dictionary<string, object>>>(File.ReadAllText(p));
                foreach (var d in list) statsCache[(int)L(d["id"])] = d;
            }
            catch (Exception ex) { Log("itemstats.json unreadable, refetching: " + ex.Message); }
        }

        static void SaveStatsCache()
        {
            if (cfg == null || cfg.Demo) return;
            string p = StatsPath();
            File.WriteAllText(p + ".tmp", NewSer().Serialize(statsCache.Values.ToList()));
            if (File.Exists(p)) File.Delete(p);
            File.Move(p + ".tmp", p);
        }

        static Dictionary<string, object> Sub(Dictionary<string, object> d, string k)
        {
            return d != null && d.ContainsKey(k) ? d[k] as Dictionary<string, object> : null;
        }

        // The parts of an item that decide whether it's an upgrade.
        static Dictionary<string, object> StatsRecord(int id, Dictionary<string, object> d, string ns)
        {
            var p = Sub(d, "preview_item") ?? new Dictionary<string, object>();
            var rec = new Dictionary<string, object>();
            rec["id"] = id;
            rec["ns"] = ns;
            rec["name"] = Loc(d, "name");
            rec["q"] = SubName(d, "quality", "type");
            rec["cls"] = SubLoc(d, "item_class");
            rec["sub"] = SubLoc(d, "item_subclass");
            rec["inv"] = SubName(d, "inventory_type", "type");
            rec["req"] = d.ContainsKey("required_level") ? L(d["required_level"]) : 0;
            var armor = Sub(p, "armor");
            rec["armor"] = armor != null && armor.ContainsKey("value") ? L(armor["value"]) : 0;
            var st = new Dictionary<string, object>();
            var stats = p.ContainsKey("stats") ? p["stats"] as object[] : null;
            if (stats != null)
                foreach (var o in stats)
                {
                    var s = o as Dictionary<string, object>;
                    var t = Sub(s, "type");
                    if (t == null || !s.ContainsKey("value")) continue;
                    string k = Str(t, "type");
                    if (k != null) st[k] = L(s["value"]);
                }
            rec["st"] = st;
            var sp = new List<string>();
            var spells = p.ContainsKey("spells") ? p["spells"] as object[] : null;
            if (spells != null)
                foreach (var o in spells)
                {
                    var s = o as Dictionary<string, object>;
                    string desc = s == null ? null : Str(s, "description");
                    if (!string.IsNullOrEmpty(desc)) sp.Add(desc);
                }
            rec["spells"] = sp;
            var reqs = Sub(p, "requirements");
            var pc = Sub(reqs, "playable_classes");
            rec["classes"] = pc == null ? "" : (Str(pc, "display_string") ?? "");
            // a profession needed to use it, e.g. "Requires Engineering (205)" on gadget trinkets and goggles
            var sk = Sub(reqs, "skill");
            rec["skill"] = sk == null ? "" : (Str(sk, "display_string") ?? "");
            rec["bind"] = SubName(p, "binding", "type") ?? "";
            var w = Sub(p, "weapon");
            var dps = Sub(w, "dps");
            rec["dps"] = dps != null && dps.ContainsKey("value") ? Convert.ToDouble(dps["value"], CultureInfo.InvariantCulture) : 0.0;
            rec["unique"] = p.ContainsKey("unique_equipped");
            return rec;
        }

        // Stats for many items at once. Cached on disk; at most 40 new lookups per call, so the page
        // asks again while "pending" is above 0.
        // Records cached before "skill" was kept: refetch the slots where a profession requirement is common.
        static bool MissingSkill(Dictionary<string, object> rec)
        {
            if (rec.ContainsKey("skill") || rec.ContainsKey("missing")) return false;
            string inv = rec.ContainsKey("inv") ? rec["inv"] as string : null;
            return inv == "TRINKET" || inv == "HEAD" || inv == "NECK" || inv == "FINGER";
        }

        static object ItemStats(string idsStr)
        {
            var ids = new List<int>();
            foreach (var s in (idsStr ?? "").Split(','))
            {
                int id;
                if (int.TryParse(s.Trim(), out id) && id > 0 && !ids.Contains(id)) ids.Add(id);
                if (ids.Count >= 600) break;
            }
            var outItems = new Dictionary<string, object>();
            var toFetch = new List<int>();
            int pending = 0;
            // cache hits under the lock; the slow Blizzard calls happen outside it
            lock (statsLock)
            {
                LoadStatsCache();
                foreach (int id in ids)
                {
                    Dictionary<string, object> rec;
                    if (statsCache.TryGetValue(id, out rec) && !MissingSkill(rec)) outItems[id.ToString()] = rec;
                    else if (toFetch.Count < 40) toFetch.Add(id);
                    else pending++;
                }
            }
            var got = new Dictionary<int, Dictionary<string, object>>();
            bool failed = false;
            foreach (int id in toFetch)
            {
                // after one failure (rate limit, maintenance) leave the rest for a later call
                if (failed) { pending++; continue; }
                Dictionary<string, object> rec = null;
                foreach (var ns in ItemNamespaces())
                {
                    // the later-era Classic data has rebalanced items: not what Forever players get
                    if (ns.StartsWith("static-classic-")) continue;
                    try
                    {
                        var r = ApiGet("/data/wow/item/" + id, ns);
                        if (r.Status == 404) continue;
                        if (r.Status != 200) { failed = true; break; }
                        rec = StatsRecord(id, (Dictionary<string, object>)NewSer().DeserializeObject(r.Body), ns);
                    }
                    catch (Exception ex) { Log("Item stats " + id + ": " + Inner(ex)); failed = true; }
                    break;
                }
                // a temporary API error isn't cached; "missing" (404 everywhere) is
                if (failed) { pending++; continue; }
                if (rec == null) rec = new Dictionary<string, object> { { "id", id }, { "missing", true } };
                got[id] = rec;
                outItems[id.ToString()] = rec;
            }
            if (got.Count > 0)
                lock (statsLock)
                {
                    foreach (var kv in got) statsCache[kv.Key] = kv.Value;
                    SaveStatsCache();
                }
            var res = new Dictionary<string, object> { { "items", outItems }, { "pending", pending } };
            if (failed) res["error"] = "Blizzard's item API is failing right now; try again in a minute.";
            return res;
        }

        // Full item data (stats, slot, armor) from Blizzard's item API, Forever data first.
        static object ItemInfo(string idStr)
        {
            int id;
            if (!int.TryParse(idStr, out id) || id <= 0) throw new Exception("bad id");
            foreach (var ns in ItemNamespaces())
            {
                var r = ApiGet("/data/wow/item/" + id, ns);
                if (r.Status == 404) continue;
                var o = new Dictionary<string, object>();
                o["status"] = r.Status; o["ns"] = ns;
                try { o["data"] = NewSer().DeserializeObject(r.Body); } catch { o["data"] = Trim(r.Body); }
                return o;
            }
            return new Dictionary<string, object> { { "status", 404 } };
        }

        // ------------------------------------------------------------------ AltLedger (the addon's saved file)

        static readonly object ledgerLock = new object();
        static readonly Dictionary<string, KeyValuePair<DateTime, object>> ledgerCache = new Dictionary<string, KeyValuePair<DateTime, object>>();

        // Game folders that may hold WTF\Account: the configured one, or every flavor folder (_forever_, _classic_era_, ...) of the usual installs.
        static List<string> WowRoots()
        {
            var roots = new List<string>();
            string over = Environment.GetEnvironmentVariable("FOREVER_AH_WOWPATH");
            if (string.IsNullOrEmpty(over)) over = cfg.WowPath;
            if (!string.IsNullOrEmpty(over)) { roots.Add(over); return roots; }
            var bases = new[] {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "World of Warcraft"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "World of Warcraft"),
            };
            foreach (var b in bases.Distinct())
            {
                if (!Directory.Exists(b)) continue;
                foreach (var d in Directory.GetDirectories(b))
                    if (Path.GetFileName(d).StartsWith("_")) roots.Add(d);
            }
            return roots;
        }

        // Every character the addon has recorded, merged across WoW accounts (newest record wins).
        static object Ledger()
        {
            var res = new Dictionary<string, object>();
            var roots = WowRoots();
            var files = new List<object>();
            var chars = new Dictionary<string, object>();
            var seenAt = new Dictionary<string, long>();
            object iface = null, version = null;
            foreach (var root in roots)
            {
                string acct = Path.Combine(Path.Combine(root, "WTF"), "Account");
                if (!Directory.Exists(acct)) continue;
                foreach (var a in Directory.GetDirectories(acct))
                {
                    string file = Path.Combine(Path.Combine(a, "SavedVariables"), "AltLedger.lua");
                    if (!File.Exists(file)) continue;
                    var fi = new FileInfo(file);
                    var info = new Dictionary<string, object> { { "path", file }, { "modified", (long)(fi.LastWriteTimeUtc - new DateTime(1970, 1, 1)).TotalSeconds } };
                    files.Add(info);
                    object db;
                    try { db = ReadLedgerFile(file, fi.LastWriteTimeUtc); }
                    catch (Exception ex) { info["error"] = Inner(ex); continue; }
                    var d = db as Dictionary<string, object>;
                    if (d == null) { info["error"] = "AltLedgerDB not found in the file"; continue; }
                    if (d.ContainsKey("clientInterface")) iface = d["clientInterface"];
                    if (d.ContainsKey("addonVersion")) version = d["addonVersion"];
                    var cs = d.ContainsKey("chars") ? d["chars"] as Dictionary<string, object> : null;
                    if (cs == null) continue;
                    foreach (var kv in cs)
                    {
                        var c = kv.Value as Dictionary<string, object>;
                        if (c == null) continue;
                        long at = c.ContainsKey("moneyAt") ? Convert.ToInt64(c["moneyAt"], CultureInfo.InvariantCulture) : 0;
                        long prev;
                        if (seenAt.TryGetValue(kv.Key, out prev) && prev >= at) continue;
                        seenAt[kv.Key] = at;
                        // a copy: the cached record is shared by every request
                        var copy = new Dictionary<string, object>(c);
                        copy["account"] = Path.GetFileName(a);
                        chars[kv.Key] = copy;
                    }
                }
            }
            res["searched"] = roots;
            res["files"] = files;
            res["found"] = files.Count > 0;
            res["chars"] = chars;
            res["clientInterface"] = iface;
            res["addonVersion"] = version;
            res["now"] = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalSeconds;
            return res;
        }

        static object ReadLedgerFile(string file, DateTime mtime)
        {
            lock (ledgerLock)
            {
                KeyValuePair<DateTime, object> hit;
                if (ledgerCache.TryGetValue(file, out hit) && hit.Key == mtime) return hit.Value;
                string text;
                // the game may be writing it: share the file rather than lock it
                using (var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var sr = new StreamReader(fs, Encoding.UTF8))
                    text = sr.ReadToEnd();
                var vars = new LuaSaved(text).ReadAll();
                object db = vars.ContainsKey("AltLedgerDB") ? vars["AltLedgerDB"] : null;
                ledgerCache[file] = new KeyValuePair<DateTime, object>(mtime, db);
                return db;
            }
        }

        // Reads a WoW SavedVariables file: "Name = value" statements whose values are Lua literals
        // (tables, strings, numbers, booleans, nil). A table keyed 1..n becomes a list; any other becomes a dictionary.
        class LuaSaved
        {
            readonly string s; int i;
            public LuaSaved(string text) { s = text; i = 0; }

            public Dictionary<string, object> ReadAll()
            {
                var vars = new Dictionary<string, object>();
                while (true)
                {
                    Skip();
                    if (i >= s.Length) break;
                    string name = Ident();
                    Skip(); Expect('=');
                    vars[name] = Value();
                    Skip();
                    if (i < s.Length && s[i] == ';') i++;
                }
                return vars;
            }

            Exception Err(string what) { return new Exception("Lua parse: " + what + " at character " + i); }

            void Skip()
            {
                while (i < s.Length)
                {
                    char c = s[i];
                    if (char.IsWhiteSpace(c)) { i++; continue; }
                    if (c == '-' && i + 1 < s.Length && s[i + 1] == '-')
                    {
                        if (i + 3 < s.Length && s[i + 2] == '[' && s[i + 3] == '[')
                        {
                            int end = s.IndexOf("]]", i + 4, StringComparison.Ordinal);
                            i = end < 0 ? s.Length : end + 2;
                        }
                        else
                        {
                            while (i < s.Length && s[i] != '\n') i++;
                        }
                        continue;
                    }
                    break;
                }
            }

            void Expect(char c)
            {
                if (i >= s.Length || s[i] != c) throw Err("expected '" + c + "'");
                i++;
            }

            string Ident()
            {
                int st = i;
                while (i < s.Length && (char.IsLetterOrDigit(s[i]) || s[i] == '_')) i++;
                if (i == st) throw Err("expected a name");
                return s.Substring(st, i - st);
            }

            object Value()
            {
                Skip();
                if (i >= s.Length) throw Err("unexpected end");
                char c = s[i];
                if (c == '{') return Table();
                if (c == '"' || c == '\'') return Str();
                if (c == '-' || c == '.' || char.IsDigit(c)) return Num();
                string w = Ident();
                if (w == "true") return true;
                if (w == "false") return false;
                if (w == "nil") return null;
                throw Err("unexpected '" + w + "'");
            }

            object Num()
            {
                int st = i;
                if (s[i] == '-') i++;
                while (i < s.Length && (char.IsLetterOrDigit(s[i]) || s[i] == '.' || ((s[i] == '+' || s[i] == '-') && (s[i - 1] == 'e' || s[i - 1] == 'E')))) i++;
                string t = s.Substring(st, i - st);
                double d;
                if (t.StartsWith("0x") || t.StartsWith("-0x"))
                {
                    bool neg = t[0] == '-';
                    long h = Convert.ToInt64(t.Substring(neg ? 3 : 2), 16);
                    return neg ? -h : h;
                }
                if (!double.TryParse(t, NumberStyles.Float, CultureInfo.InvariantCulture, out d))
                {
                    if (t == "inf" || t == "1.#INF") return double.MaxValue;
                    throw Err("bad number '" + t + "'");
                }
                if (Math.Floor(d) == d && Math.Abs(d) < 9e15) return (long)d;
                return d;
            }

            string Str()
            {
                char q = s[i++];
                var sb = new StringBuilder();
                while (true)
                {
                    if (i >= s.Length) throw Err("unterminated string");
                    char c = s[i++];
                    if (c == q) break;
                    if (c != '\\') { sb.Append(c); continue; }
                    if (i >= s.Length) throw Err("unterminated string");
                    char e = s[i++];
                    switch (e)
                    {
                        case 'n': sb.Append('\n'); break;
                        case 't': sb.Append('\t'); break;
                        case 'r': sb.Append('\r'); break;
                        case 'a': sb.Append('\a'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'v': sb.Append('\v'); break;
                        case '\n': sb.Append('\n'); break;
                        case '\r': sb.Append('\n'); if (i < s.Length && s[i] == '\n') i++; break;
                        default:
                            if (char.IsDigit(e))
                            {
                                int v = e - '0', n = 1;
                                while (n < 3 && i < s.Length && char.IsDigit(s[i])) { v = v * 10 + (s[i++] - '0'); n++; }
                                sb.Append((char)v);
                            }
                            else sb.Append(e); // \\ \" \' and anything else
                            break;
                    }
                }
                return sb.ToString();
            }

            object Table()
            {
                Expect('{');
                var dict = new Dictionary<string, object>();
                long next = 1;
                while (true)
                {
                    Skip();
                    if (i >= s.Length) throw Err("unterminated table");
                    if (s[i] == '}') { i++; break; }
                    object key;
                    if (s[i] == '[')
                    {
                        i++;
                        key = Value();
                        Skip(); Expect(']');
                        Skip(); Expect('=');
                    }
                    else
                    {
                        // "name = value" or a bare list value
                        int save = i;
                        if (char.IsLetter(s[i]) || s[i] == '_')
                        {
                            string w = Ident();
                            Skip();
                            if (i < s.Length && s[i] == '=' && (i + 1 >= s.Length || s[i + 1] != '=')) { i++; key = w; }
                            else { i = save; key = next; }
                        }
                        else key = next;
                    }
                    object val = Value();
                    if (key is long && (long)key == next) next++;
                    string k = Convert.ToString(key, CultureInfo.InvariantCulture);
                    if (val != null) dict[k] = val;
                    Skip();
                    if (i < s.Length && (s[i] == ',' || s[i] == ';')) i++;
                }
                // 1..n with no gaps: a list
                bool isList = dict.Count > 0;
                for (int n = 1; isList && n <= dict.Count; n++)
                    if (!dict.ContainsKey(n.ToString(CultureInfo.InvariantCulture))) isList = false;
                if (!isList) return dict;
                var list = new List<object>();
                for (int n = 1; n <= dict.Count; n++) list.Add(dict[n.ToString(CultureInfo.InvariantCulture)]);
                return list;
            }
        }

        // A Forever character's public profile. Forever is realmless: the path is "first-last", lowercase.
        // part: "" (summary), "equipment", "statistics", "specializations" or "professions".
        static object Character(string name, string part)
        {
            string slug = (name ?? "").Trim().ToLowerInvariant().Replace(' ', '-');
            if (slug.Length == 0 || slug.Length > 60) throw new Exception("name required");
            foreach (char ch in slug) if (!(char.IsLetter(ch) || ch == '-')) throw new Exception("bad name");
            string[] okParts = { "", "equipment", "statistics", "specializations", "professions" };
            part = (part ?? "").Trim().ToLowerInvariant();
            if (Array.IndexOf(okParts, part) < 0) throw new Exception("bad part");
            string p = "/profile/wow/character/" + Uri.EscapeDataString(slug) + (part.Length > 0 ? "/" + part : "");
            var r = ApiGet(p, "profile-forever-" + cfg.Region);
            var o = new Dictionary<string, object>();
            o["status"] = r.Status;
            o["path"] = p;
            object data = null;
            try { data = NewSer().DeserializeObject(r.Body); } catch { data = Trim(r.Body); }
            o["data"] = data;
            return o;
        }

        static void Json(HttpListenerContext ctx, object o)
        {
            byte[] b = Encoding.UTF8.GetBytes(NewSer().Serialize(o));
            ctx.Response.ContentType = "application/json; charset=utf-8";
            ctx.Response.Headers["Cache-Control"] = "no-store";
            ctx.Response.ContentLength64 = b.Length;
            ctx.Response.OutputStream.Write(b, 0, b.Length);
            ctx.Response.OutputStream.Close();
        }

        static void ServeFile(HttpListenerContext ctx, string path)
        {
            if (path == "/" || path == "") path = "/index.html";
            string full = Path.GetFullPath(Path.Combine(webDir, path.TrimStart('/').Replace('/', Path.DirectorySeparatorChar)));
            if (!full.StartsWith(Path.GetFullPath(webDir), StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            {
                ctx.Response.StatusCode = 404; ctx.Response.OutputStream.Close(); return;
            }
            string ext = Path.GetExtension(full).ToLowerInvariant();
            string type = ext == ".html" ? "text/html; charset=utf-8" : ext == ".js" ? "text/javascript; charset=utf-8"
                : ext == ".css" ? "text/css; charset=utf-8" : ext == ".svg" ? "image/svg+xml" : "application/octet-stream";
            byte[] b = File.ReadAllBytes(full);
            ctx.Response.ContentType = type;
            ctx.Response.Headers["Cache-Control"] = "no-cache";
            ctx.Response.ContentLength64 = b.Length;
            ctx.Response.OutputStream.Write(b, 0, b.Length);
            ctx.Response.OutputStream.Close();
        }

        // ---------------------------------------------------------------- api payloads

        static object Status()
        {
            var hs = new List<object>();
            lock (storeLock)
            {
                foreach (var h in houses)
                    hs.Add(new Dictionary<string, object> {
                        { "key", h.Key }, { "label", h.Label }, { "id", h.Id },
                        { "snapshots", h.Snaps.Count },
                        { "firstTs", h.Snaps.Count > 0 ? h.Snaps[0] : 0 },
                        { "lastTs", h.Snaps.Count > 0 ? h.Snaps[h.Snaps.Count - 1] : 0 },
                        { "auctions", h.LastAuctionCount }, { "items", h.Latest.Count },
                        { "error", h.LastError },
                        { "lastAttempt", h.LastAttempt == DateTime.MinValue ? 0 : Unix(h.LastAttempt) }
                    });
            }
            int cached, pending, iconsPending, named;
            lock (itemLock)
            {
                cached = items.Count; pending = itemQueued.Count; iconsPending = iconQueue.Count;
                named = items.Values.Count(x => x.name != null);
            }
            List<string> lines;
            lock (log) lines = log.Skip(Math.Max(0, log.Count - 40)).ToList();
            return new Dictionary<string, object> {
                { "demo", cfg.Demo }, { "region", cfg.Region }, { "ruleset", cfg.Ruleset }, { "pollMinutes", cfg.PollMinutes },
                { "houses", hs }, { "itemsCached", cached }, { "itemsPending", pending }, { "itemsNamed", named }, { "iconsPending", iconsPending },
                { "nextPoll", nextPoll == DateTime.MinValue ? 0 : Unix(nextPoll) }, { "now", Unix(DateTime.UtcNow) },
                { "log", lines }
            };
        }

        // Per house summary for one item:
        // [min, market, median, qty, count, cheap, avg7Market, soldPerDay7, market24hAgo,
        //  countThen, minThen, soldSince]  (the last three compare against the reference snapshot
        //  CompHours before the latest one; countThen is -1 when there is no earlier snapshot)
        const int CompHours = 6;

        // The snapshot to compare against: the newest one at least CompHours older than the latest,
        // or the oldest one while history is shorter than that. 0 (no comparison) when there is
        // only one snapshot, when the window would stretch past 2 × CompHours (the collector was
        // off), or when it spans a gap over 12h (Ingest can't estimate sales across those).
        static int RefSnap(House h)
        {
            int n = h.Snaps.Count;
            if (n < 2) return 0;
            int last = h.Snaps[n - 1];
            int target = last - CompHours * 3600;
            int idx = 0;
            for (int i = n - 2; i >= 0; i--) if (h.Snaps[i] <= target) { idx = i; break; }
            if (last - h.Snaps[idx] > 2 * CompHours * 3600) return 0;
            for (int i = idx + 1; i < n; i++) if (h.Snaps[i] - h.Snaps[i - 1] > 12 * 3600) return 0;
            return h.Snaps[idx];
        }

        static double SpanDays(House h, int now)
        {
            if (h.Snaps.Count < 2) return 0;
            int from7 = now - 7 * 86400;
            int first = h.Snaps.FirstOrDefault(t => t >= from7);
            return Math.Max(1.0 / 24, (h.Snaps[h.Snaps.Count - 1] - first) / 86400.0);
        }

        static object[] Summ(House h, int item, int now, double spanDays, int refTs)
        {
            Point p;
            List<Point> hist;
            h.Hist.TryGetValue(item, out hist);
            bool listed = h.Latest.TryGetValue(item, out p) && p.Qty > 0;
            int from7 = now - 7 * 86400;
            double sumM = 0; int nM = 0; long sold7 = 0; long m24 = 0;
            if (hist != null)
            {
                int c24 = now - 86400;
                for (int i = hist.Count - 1; i >= 0; i--)
                {
                    var x = hist[i];
                    if (x.Ts < from7) break;
                    if (x.Market > 0) { sumM += x.Market; nM++; }
                    sold7 += x.Sold;
                    if (x.Ts <= c24 && m24 == 0 && x.Market > 0) m24 = x.Market;
                }
            }
            if (!listed && sold7 == 0 && nM == 0) return null;
            // sales are measured over the span covered by snapshots in the window
            double soldPerDay = spanDays > 0 ? sold7 / spanDays : 0;
            // Competition signals: auctions and lowest price at the reference snapshot, units sold since.
            int countThen = -1; long minThen = 0; long soldSince = 0;
            if (refTs > 0)
            {
                countThen = 0; // no point at refTs means the item wasn't listed then
                if (hist != null)
                    for (int i = hist.Count - 1; i >= 0; i--)
                    {
                        var x = hist[i];
                        if (x.Ts < refTs) break;
                        if (x.Ts == refTs) { countThen = x.Count; minThen = x.Qty > 0 ? x.Min : 0; }
                        else soldSince += x.Sold;
                    }
            }
            return new object[] {
                listed ? p.Min : 0, listed ? p.Market : 0, listed ? p.Median : 0, listed ? p.Qty : 0, listed ? p.Count : 0, listed ? p.Cheap : 0,
                nM > 0 ? (long)Math.Round(sumM / nM) : 0, Math.Round(soldPerDay, 1), m24,
                countThen, minThen, soldSince
            };
        }

        static object Market()
        {
            int now = Unix(DateTime.UtcNow);
            var rows = new List<object>();
            var ts = new Dictionary<string, object>();
            var refTsOut = new Dictionary<string, object>();
            lock (storeLock)
            {
                var ids = new HashSet<int>();
                var spans = new double[houses.Length];
                var refs = new int[houses.Length];
                for (int i = 0; i < houses.Length; i++)
                {
                    var h = houses[i];
                    foreach (var k in h.Latest.Keys) ids.Add(k);
                    ts[h.Key] = h.Snaps.Count > 0 ? h.Snaps[h.Snaps.Count - 1] : 0;
                    spans[i] = SpanDays(h, now);
                    refs[i] = RefSnap(h);
                    refTsOut[h.Key] = refs[i];
                }
                foreach (var id in ids)
                {
                    ItemMeta m;
                    lock (itemLock) items.TryGetValue(id, out m);
                    var row = new Dictionary<string, object>();
                    row["id"] = id;
                    if (m != null)
                    {
                        row["name"] = m.name; row["q"] = m.quality; row["cls"] = m.cls; row["sub"] = m.sub;
                        row["lvl"] = m.level; row["req"] = m.reqLevel; row["sell"] = VendorPrice(m); row["icon"] = m.icon;
                    }
                    for (int i = 0; i < houses.Length; i++) row[houses[i].Key] = Summ(houses[i], id, now, spans[i], refs[i]);
                    rows.Add(row);
                }
            }
            var hs = houses.Select(h => (object)new Dictionary<string, object> { { "key", h.Key }, { "label", h.Label }, { "id", h.Id } }).ToList();
            return new Dictionary<string, object> { { "demo", cfg.Demo }, { "now", now }, { "ts", ts }, { "refTs", refTsOut }, { "houses", hs }, { "items", rows } };
        }

        // ---------------------------------------------------------------- planner statistics

        // Per item and house, over a window of `hours` that ends at the house's newest snapshot at or
        // before `asOf` (default: now). Lets the planner judge how reliably an item sells, and lets the
        // self-test rebuild what the planner would have said at an earlier time. Array layout:
        //  0 min, 1 cheap, 2 qty, 3 count     at the window's last snapshot (zeros when not listed)
        //  4 p20, 5 median, 6 p80             of the lowest buyout over the snapshots it was listed
        //  7 sold, 8 snapshots with a sale, 9 snapshots listed
        //  10 median lowest buyout in the last 24h, 11 median before that (0 when none)
        //  12 auctions at the snapshot ~24h before the end (-1 when history is shorter), 13 sold in the last 24h
        //  14 median and 15 25th percentile of the price sales went at (the cheapest listing at the
        //     snapshot before each sale), 16 how many sales that's based on
        // Sales at the window's first snapshot happened before the window, so they're left out.
        static object Stats(string hoursStr, string asOfStr)
        {
            int hours;
            if (!int.TryParse(hoursStr, out hours) || hours < 6) hours = 72;
            if (hours > 24 * 14) hours = 24 * 14;
            int asOf;
            if (!int.TryParse(asOfStr, out asOf) || asOf <= 0) asOf = int.MaxValue;
            var info = new Dictionary<string, object>();
            var rows = new Dictionary<string, object>();
            lock (storeLock)
            {
                int nh = houses.Length;
                var end = new int[nh]; var first = new int[nh]; var ref24 = new int[nh]; var has24 = new bool[nh];
                for (int i = 0; i < nh; i++)
                {
                    var sn = houses[i].Snaps.Where(t => t <= asOf).ToList();
                    if (sn.Count == 0) continue;
                    end[i] = sn[sn.Count - 1];
                    int from = end[i] - hours * 3600;
                    first[i] = sn.First(t => t >= from);
                    int r24 = first[i];
                    for (int k = sn.Count - 1; k >= 0; k--) if (sn[k] <= end[i] - 86400) { r24 = sn[k]; break; }
                    if (r24 < first[i]) r24 = first[i];
                    ref24[i] = r24;
                    has24[i] = end[i] - r24 >= 20 * 3600;
                    int nWin = sn.Count(t => t >= first[i]);
                    info[houses[i].Key] = new Dictionary<string, object> {
                        { "end", end[i] }, { "first", first[i] }, { "ref24", r24 }, { "n", nWin },
                        { "n24", sn.Count(t => t > r24) },
                        { "spanH", Math.Round((end[i] - first[i]) / 3600.0, 2) },
                        { "span24H", Math.Round((end[i] - r24) / 3600.0, 2) }
                    };
                }
                var ids = new HashSet<int>();
                for (int i = 0; i < nh; i++) if (end[i] > 0) foreach (var k in houses[i].Hist.Keys) ids.Add(k);
                foreach (var id in ids)
                {
                    var row = new object[nh];
                    bool any = false;
                    for (int i = 0; i < nh; i++)
                    {
                        if (end[i] == 0) continue;
                        List<Point> l;
                        if (!houses[i].Hist.TryGetValue(id, out l)) continue;
                        row[i] = HouseStats(l, first[i], end[i], ref24[i], has24[i]);
                        if (row[i] != null) any = true;
                    }
                    if (any) rows[id.ToString(CultureInfo.InvariantCulture)] = row;
                }
            }
            var keys = houses.Select(h => (object)h.Key).ToList();
            var res = new Dictionary<string, object> { { "hours", hours }, { "keys", keys }, { "info", info }, { "items", rows } };
            // a past window can hold items nothing lists any more: send their names and vendor prices too
            if (asOf != int.MaxValue)
            {
                var meta = new Dictionary<string, object>();
                lock (itemLock)
                    foreach (var k in rows.Keys)
                    {
                        ItemMeta m;
                        if (items.TryGetValue(int.Parse(k, CultureInfo.InvariantCulture), out m) && m.name != null)
                            meta[k] = new object[] { m.name, VendorPrice(m), m.quality, m.icon };
                    }
                res["meta"] = meta;
            }
            return res;
        }

        static long Pct(List<long> sorted, double q)
        {
            if (sorted.Count == 0) return 0;
            return sorted[(int)Math.Floor(q * (sorted.Count - 1))];
        }

        static object[] HouseStats(List<Point> l, int first, int end, int ref24, bool has24)
        {
            var mins = new List<long>(); var mins24 = new List<long>(); var minsPrev = new List<long>();
            var saleAt = new List<long>();
            long sold = 0, sold24 = 0; int withSale = 0, listed = 0, countThen = has24 ? 0 : -1;
            bool any = false, hasLast = false; Point last = new Point();
            bool hasPrev = false; Point prev = new Point();
            foreach (var p in l)
            {
                if (p.Ts > end) break;
                if (p.Ts < first) { prev = p; hasPrev = true; continue; }
                any = true;
                if (p.Ts > first)
                {
                    sold += p.Sold;
                    if (p.Sold > 0)
                    {
                        withSale++;
                        // what a sale paid, roughly: the cheapest listing at the snapshot before it
                        if (hasPrev && prev.Qty > 0 && p.Ts - prev.Ts <= 3 * 3600) saleAt.Add(prev.Min);
                    }
                    if (p.Ts > ref24) sold24 += p.Sold;
                }
                prev = p; hasPrev = true;
                if (p.Qty > 0)
                {
                    listed++;
                    mins.Add(p.Min);
                    if (p.Ts > ref24) mins24.Add(p.Min); else minsPrev.Add(p.Min);
                }
                if (has24 && p.Ts == ref24) countThen = p.Count;
                if (p.Ts == end) { last = p; hasLast = true; }
            }
            if (!any) return null;
            mins.Sort(); mins24.Sort(); minsPrev.Sort(); saleAt.Sort();
            bool on = hasLast && last.Qty > 0;
            return new object[] {
                on ? last.Min : 0, on ? last.Cheap : 0, on ? last.Qty : 0, on ? last.Count : 0,
                Pct(mins, 0.2), Pct(mins, 0.5), Pct(mins, 0.8),
                sold, withSale, listed,
                // the 24h trend needs a real day of history before it, not one early snapshot
                has24 && minsPrev.Count >= 3 ? Pct(mins24, 0.5) : 0, has24 && minsPrev.Count >= 3 ? Pct(minsPrev, 0.5) : 0,
                countThen, sold24,
                Pct(saleAt, 0.5), Pct(saleAt, 0.25), saleAt.Count
            };
        }

        // Snapshots after `from` up to `to` for a few items, to check what really happened after the
        // planner's earlier picks: per item and house, [ts, min (0 = not listed), qty, count, sold].
        static object Outcomes(string idsStr, string fromStr, string toStr)
        {
            int from, to;
            int.TryParse(fromStr, out from);
            if (!int.TryParse(toStr, out to) || to <= 0) to = int.MaxValue;
            var ids = new List<int>();
            foreach (var s in (idsStr ?? "").Split(','))
            {
                int id;
                if (int.TryParse(s, out id) && !ids.Contains(id)) ids.Add(id);
                if (ids.Count >= 400) break;
            }
            return OutcomesFor(ids, from, to);
        }

        // Outcomes without the 400-id cap (the export writes them for every item at once).
        static Dictionary<string, object> OutcomesFor(List<int> ids, int from, int to)
        {
            var snaps = new Dictionary<string, object>();
            var items = new Dictionary<string, object>();
            lock (storeLock)
            {
                foreach (var h in houses) snaps[h.Key] = h.Snaps.Where(t => t > from && t <= to).Select(t => (object)t).ToList();
                foreach (var id in ids)
                {
                    var per = new Dictionary<string, object>();
                    foreach (var h in houses)
                    {
                        var pts = new List<object>();
                        List<Point> l;
                        if (h.Hist.TryGetValue(id, out l))
                            foreach (var p in l)
                                if (p.Ts > from && p.Ts <= to)
                                    pts.Add(new object[] { p.Ts, p.Qty > 0 ? p.Min : 0, p.Qty, p.Count, p.Sold });
                        per[h.Key] = pts;
                    }
                    items[id.ToString(CultureInfo.InvariantCulture)] = per;
                }
            }
            return new Dictionary<string, object> { { "snaps", snaps }, { "items", items } };
        }

        static object ItemDetail(string idStr, string daysStr)
        {
            int id; int.TryParse(idStr, out id);
            int days; if (!int.TryParse(daysStr, out days) || days <= 0) days = 7;
            int from = Unix(DateTime.UtcNow) - days * 86400;
            var series = new Dictionary<string, object>();
            lock (storeLock)
            {
                foreach (var h in houses)
                {
                    List<Point> hist;
                    var pts = new List<object>();
                    if (h.Hist.TryGetValue(id, out hist))
                        foreach (var p in hist)
                            if (p.Ts >= from) pts.Add(new object[] { p.Ts, p.Min, p.Market, p.Median, p.Qty, p.Count, p.Sold });
                    series[h.Key] = pts;
                }
            }
            ItemMeta m;
            lock (itemLock) items.TryGetValue(id, out m);
            return new Dictionary<string, object> { { "id", id }, { "meta", m }, { "days", days }, { "series", series } };
        }

        // ---------------------------------------------------------------- export (the hosted copy, built by CI)

        // The site password guards public files that anyone can download and try passwords on offline.
        public const int MinSitePassword = 10;

        // Config for the export and the test hooks: config.json when present (else defaults), then the
        // environment: BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET and FOREVER_AH_KEEPDAYS. Never demo data.
        static Config LoadExportConfig(string rootDir)
        {
            Config c = null;
            string cfgPath = Path.Combine(rootDir, "config.json");
            if (File.Exists(cfgPath)) c = NewSer().Deserialize<Config>(File.ReadAllText(cfgPath));
            if (c == null) c = new Config();
            string v = Environment.GetEnvironmentVariable("BLIZZARD_CLIENT_ID");
            if (!string.IsNullOrEmpty(v)) c.ClientId = v;
            v = Environment.GetEnvironmentVariable("BLIZZARD_CLIENT_SECRET");
            if (!string.IsNullOrEmpty(v)) c.ClientSecret = v;
            v = Environment.GetEnvironmentVariable("FOREVER_AH_KEEPDAYS");
            int kd;
            if (!string.IsNullOrEmpty(v) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out kd) && kd > 0) c.KeepDays = kd;
            c.Demo = false;
            return c;
        }

        // Builds the hosted site's sealed data files (see site/export.ps1). No listener, no background threads.
        // poll: pull one snapshot per house first, then names (about 4 minutes at most) and up to 300 icons.
        // The real data folder is only written when polling without dataDirOverride (the CI case).
        public static void RunExport(string rootDir, string dataDirOverride, string outDir, string password, bool poll)
        {
            if (string.IsNullOrEmpty(password)) throw new Exception("No site password: set SITE_PASSWORD.");
            if (password.Length < MinSitePassword)
                throw new Exception("The site password (SITE_PASSWORD) must be at least " + MinSitePassword + " characters: the encrypted files are public, so a short one can be guessed.");
            if (string.IsNullOrEmpty(outDir)) throw new Exception("No output folder given.");
            var sw = System.Diagnostics.Stopwatch.StartNew();
            root = rootDir;
            dataDir = string.IsNullOrEmpty(dataDirOverride) ? Path.Combine(root, "data") : dataDirOverride;
            webDir = Path.Combine(root, "web");
            readOnlyData = string.IsNullOrEmpty(dataDirOverride) && !poll;
            cfg = LoadExportConfig(root);
            if (poll && (string.IsNullOrEmpty(cfg.ClientId) || cfg.ClientId.StartsWith("YOUR") || string.IsNullOrEmpty(cfg.ClientSecret)))
                throw new Exception("Polling needs BLIZZARD_CLIENT_ID and BLIZZARD_CLIENT_SECRET.");
            if (!readOnlyData) Directory.CreateDirectory(dataDir);

            LoadStore();
            running = true;
            try
            {
                if (poll) ExportPoll();
                Compact();
                WriteExport(outDir, password);
                // the history itself, sealed, so a job that lost its cache can carry on from the live site
                WriteBackup(dataDir, Path.Combine(outDir, "backup.bin"), password, cfg.KeepDays);
            }
            finally
            {
                running = false;
                fetchDeadline = DateTime.MaxValue;
            }
            Log("Export written in " + sw.Elapsed.TotalSeconds.ToString("0.0", CultureInfo.InvariantCulture) + " s");
        }

        // One poll, then item names and icons synchronously (what ItemLoop and IconLoop do over time).
        static void ExportPoll()
        {
            PollOnce();
            // nothing new from any house (API down, keys revoked): fail before any site file is written,
            // so the job fails and the previous deploy stays up. One house failing is fine.
            if (houses.All(h => !string.IsNullOrEmpty(h.LastError)))
                throw new Exception("Every auction house failed to update: " + string.Join("; ", houses.Select(h => h.Label + ": " + h.LastError)));
            fetchDeadline = DateTime.UtcNow.AddMinutes(4);
            List<int> batch;
            lock (itemLock)
            {
                foreach (var h in houses) foreach (var id in h.Latest.Keys) if (!items.ContainsKey(id) && itemQueued.Add(id)) itemQueue.Enqueue(id);
                batch = itemQueue.Distinct().ToList();
                itemQueue.Clear();
            }
            if (batch.Count > 0)
            {
                try
                {
                    var left = batch;
                    var parts = new List<string>();
                    foreach (var ns in ItemNamespaces())
                    {
                        if (left.Count == 0 || DateTime.UtcNow >= fetchDeadline) break;
                        var found = SearchItems(left, ns);
                        parts.Add(found.Count + " from " + ns);
                        left = left.Where(id => !found.Contains(id)).ToList();
                    }
                    int looked = 0;
                    foreach (var id in left)
                    {
                        if (DateTime.UtcNow >= fetchDeadline) break;
                        LookupItem(id);
                        looked++;
                        Thread.Sleep(30);
                    }
                    Log("Item names: " + string.Join(", ", parts) + (left.Count > 0 ? "; looked up " + looked + " of " + left.Count + " one by one" : ""));
                }
                catch (Exception ex) { Log("Item names: " + Inner(ex)); }
            }

            // icons: items listed right now first, at most 300 a run
            var listed = new HashSet<int>();
            foreach (var h in houses) foreach (var id in h.Latest.Keys) listed.Add(id);
            List<int> iconIds;
            lock (itemLock)
            {
                iconIds = items.Values.Where(m => m.icon == null && !m.missing).OrderBy(m => listed.Contains(m.id) ? 0 : 1)
                    .Select(m => m.id).Take(300).ToList();
                iconQueue.Clear();
            }
            var iconDeadline = DateTime.UtcNow.AddMinutes(3);
            var nss = ItemNamespaces();
            int got = 0, failed = 0;
            foreach (var id in iconIds)
            {
                if (DateTime.UtcNow >= iconDeadline || failed >= 5) break;
                try
                {
                    string icon = FetchIcon(id, nss);
                    lock (itemLock) { ItemMeta m; if (items.TryGetValue(id, out m)) m.icon = icon; }
                    got++;
                }
                catch (Exception) { failed++; }
                Thread.Sleep(25);
            }
            if (iconIds.Count > 0) Log("Item icons: " + got + " of " + iconIds.Count);
            SaveItems();
        }

        static void WriteSealed(string dir, string name, byte[] key, object o)
        {
            byte[] plain = Encoding.UTF8.GetBytes(NewSer().Serialize(o));
            File.WriteAllBytes(Path.Combine(dir, name), ShareCrypto.Seal(key, plain));
        }

        static int InfoEnd(Dictionary<string, object> info, string k)
        {
            var d = info != null && info.ContainsKey(k) ? info[k] as Dictionary<string, object> : null;
            return d != null && d.ContainsKey("end") ? Convert.ToInt32(d["end"], CultureInfo.InvariantCulture) : 0;
        }

        // Every file under _site/d: the same payloads the /api endpoints answer, sealed with the site password.
        static void WriteExport(string outDir, string password)
        {
            Directory.CreateDirectory(outDir);
            string itemsDir = Path.Combine(outDir, "items");
            Directory.CreateDirectory(itemsDir);
            byte[] key = ShareCrypto.DeriveKey(password);

            // lets the page tell a wrong password from a damaged file before it fetches anything big
            var kj = new Dictionary<string, object> {
                { "v", 1 }, { "iter", ShareCrypto.Iterations },
                { "check", Convert.ToBase64String(ShareCrypto.Seal(key, Encoding.UTF8.GetBytes("ok"))) }
            };
            File.WriteAllText(Path.Combine(outDir, "key.json"), NewSer().Serialize(kj), new UTF8Encoding(false));

            // log lines with a local path in them stay off the public site
            var st = (Dictionary<string, object>)Status();
            var lines = st["log"] as List<string>;
            if (lines != null) st["log"] = lines.Where(l => !l.Contains(":\\")).ToList();
            WriteSealed(outDir, "status.bin", key, st);
            WriteSealed(outDir, "market.bin", key, Market());

            var s72 = (Dictionary<string, object>)Stats("72", null);
            WriteSealed(outDir, "stats72.bin", key, s72);

            // the planner's self-test (plan.js runCheck): T = the older of the two newest snapshots - 24h,
            // the 48h before T, and what happened in the 24h after it for every item seen in both houses
            var info = s72["info"] as Dictionary<string, object>;
            int endA = InfoEnd(info, "a"), endN = InfoEnd(info, "n");
            if (endA > 0 && endN > 0)
            {
                int T = Math.Min(endA, endN) - 86400;
                var past = (Dictionary<string, object>)Stats("48", T.ToString(CultureInfo.InvariantCulture));
                past["asOf"] = T;
                WriteSealed(outDir, "statspast.bin", key, past);
                var ids = new List<int>();
                int since = T - 172800;
                lock (storeLock)
                {
                    House ha = houses.First(h => h.Key == "a"), hn = houses.First(h => h.Key == "n");
                    foreach (var kv in ha.Hist)
                    {
                        List<Point> ln;
                        if (kv.Value.Any(p => p.Ts >= since) && hn.Hist.TryGetValue(kv.Key, out ln) && ln.Any(p => p.Ts >= since)) ids.Add(kv.Key);
                    }
                }
                ids.Sort();
                var oc = OutcomesFor(ids, T, T + 86400);
                oc["from"] = T;
                oc["to"] = T + 86400;
                WriteSealed(outDir, "outcomes.bin", key, oc);
            }
            else Log("Export: not enough history yet for the planner's self-test files");

            // item history (what /api/item answers), 128 files by id % 128
            int from = Unix(DateTime.UtcNow) - cfg.KeepDays * 86400;
            var buckets = new Dictionary<string, object>[128];
            for (int b = 0; b < 128; b++) buckets[b] = new Dictionary<string, object>();
            lock (storeLock)
            {
                var all = new SortedSet<int>();
                foreach (var h in houses) foreach (var k in h.Hist.Keys) all.Add(k);
                foreach (int id in all)
                {
                    var series = new Dictionary<string, object>();
                    foreach (var h in houses)
                    {
                        var pts = new List<object>();
                        List<Point> hist;
                        if (h.Hist.TryGetValue(id, out hist))
                            foreach (var p in hist)
                                if (p.Ts >= from) pts.Add(new object[] { p.Ts, p.Min, p.Market, p.Median, p.Qty, p.Count, p.Sold });
                        series[h.Key] = pts;
                    }
                    ItemMeta m;
                    lock (itemLock) items.TryGetValue(id, out m);
                    buckets[((id % 128) + 128) % 128][id.ToString(CultureInfo.InvariantCulture)] =
                        new Dictionary<string, object> { { "meta", m }, { "series", series } };
                }
            }
            for (int b = 0; b < 128; b++) WriteSealed(itemsDir, b.ToString(CultureInfo.InvariantCulture) + ".bin", key, buckets[b]);
        }

        // ---------------------------------------------------------------- history backup (d/backup.bin and seed/seed.bin)

        // The only file names a backup holds (and the only ones RestoreBackup writes).
        static bool BackupName(string name)
        {
            return name == "items.json" || name == "state.json"
                || System.Text.RegularExpressions.Regex.IsMatch(name, "^(history|prev)_[0-9]{1,6}\\.csv$");
        }

        // The dashboard may be writing these files right now: open them shared so neither side fails.
        static FileStream OpenShared(string path)
        {
            return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        }

        // A sealed zip of what the hosted job needs to carry on: history_*.csv (rows from the last keepDays only),
        // prev_*.csv, items.json, and state.json without the ".own" keys (your own auction ids).
        // Same encryption as the site's data files, so the backup is as private as the site.
        public static void WriteBackup(string dataDir, string outPath, string password, int keepDays)
        {
            if (string.IsNullOrEmpty(password)) throw new Exception("No password given for the backup.");
            if (keepDays <= 0) throw new Exception("keepDays must be at least 1.");
            if (!Directory.Exists(dataDir)) throw new Exception("Data folder not found: " + dataDir);
            int cutoff = Unix(DateTime.UtcNow) - keepDays * 86400;
            var utf8 = new UTF8Encoding(false);
            var notes = new List<string>();
            byte[] zipBytes;
            using (var ms = new MemoryStream())
            {
                using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true))
                {
                    foreach (var f in Directory.GetFiles(dataDir, "history_*.csv").OrderBy(x => x, StringComparer.Ordinal))
                    {
                        string name = Path.GetFileName(f);
                        if (!BackupName(name)) continue;
                        int kept = 0, dropped = 0;
                        using (var r = new StreamReader(OpenShared(f), utf8))
                        using (var w = new StreamWriter(zip.CreateEntry(name, CompressionLevel.Optimal).Open(), utf8))
                        {
                            string line;
                            while ((line = r.ReadLine()) != null)
                            {
                                if (line.Length == 0) continue;
                                int comma = line.IndexOf(',');
                                int ts;
                                if (int.TryParse(comma > 0 ? line.Substring(0, comma) : line, NumberStyles.Integer, CultureInfo.InvariantCulture, out ts) && ts < cutoff) { dropped++; continue; }
                                w.Write(line);
                                w.Write('\n');
                                kept++;
                            }
                        }
                        notes.Add(name + " " + kept + " rows" + (dropped > 0 ? " (" + dropped + " older than " + keepDays + " days left out)" : ""));
                    }
                    var whole = Directory.GetFiles(dataDir, "prev_*.csv").OrderBy(x => x, StringComparer.Ordinal).ToList();
                    whole.Add(Path.Combine(dataDir, "items.json"));
                    foreach (var f in whole)
                    {
                        string name = Path.GetFileName(f);
                        if (!BackupName(name) || !File.Exists(f)) continue;
                        using (var src = OpenShared(f))
                        using (var dst = zip.CreateEntry(name, CompressionLevel.Optimal).Open())
                            src.CopyTo(dst);
                        notes.Add(name);
                    }
                    string statePath = Path.Combine(dataDir, "state.json");
                    if (File.Exists(statePath))
                    {
                        string text;
                        using (var r = new StreamReader(OpenShared(statePath), utf8)) text = r.ReadToEnd();
                        var st = NewSer().DeserializeObject(text) as Dictionary<string, object>;
                        var clean = new Dictionary<string, object>();
                        int removed = 0;
                        if (st != null)
                            foreach (var kv in st)
                            {
                                if (kv.Key.EndsWith(".own", StringComparison.Ordinal)) removed++;
                                else clean[kv.Key] = kv.Value;
                            }
                        using (var w = new StreamWriter(zip.CreateEntry("state.json", CompressionLevel.Optimal).Open(), utf8))
                            w.Write(NewSer().Serialize(clean));
                        notes.Add("state.json (" + removed + " .own keys left out)");
                    }
                }
                zipBytes = ms.ToArray();
            }
            byte[] blob = ShareCrypto.Seal(ShareCrypto.DeriveKey(password), zipBytes);
            string full = Path.GetFullPath(outPath);
            string dir = Path.GetDirectoryName(full);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.WriteAllBytes(full + ".tmp", blob);
            if (File.Exists(full)) File.Delete(full);
            File.Move(full + ".tmp", full);
            Log("Backup written (" + (blob.Length / 1048576.0).ToString("0.0", CultureInfo.InvariantCulture) + " MB): " + string.Join(", ", notes));
        }

        // Unpacks a WriteBackup file into dataDir (created when missing). Throws on a wrong password or a damaged
        // file before anything is written; only the backup's own file names are written, nothing outside dataDir.
        public static void RestoreBackup(string blobPath, string password, string dataDir)
        {
            if (string.IsNullOrEmpty(password)) throw new Exception("No password given for the backup.");
            byte[] zipBytes;
            try { zipBytes = ShareCrypto.Open(ShareCrypto.DeriveKey(password), File.ReadAllBytes(blobPath)); }
            catch (CryptographicException ex) { throw new Exception("Could not open the history backup: " + ex.Message); }
            Directory.CreateDirectory(dataDir);
            int n = 0;
            using (var ms = new MemoryStream(zipBytes))
            using (var zip = new ZipArchive(ms, ZipArchiveMode.Read))
            {
                // every name is checked before the first file is written
                foreach (var e in zip.Entries)
                {
                    string nm = e.FullName ?? "";
                    if (nm.Length == 0 || nm.IndexOf('/') >= 0 || nm.IndexOf('\\') >= 0 || nm.IndexOf(':') >= 0 || nm.Contains(".."))
                        throw new Exception("The history backup holds an unexpected path: " + Trim(nm));
                }
                foreach (var e in zip.Entries)
                {
                    if (!BackupName(e.FullName)) { Log("Backup: skipped unexpected file " + Trim(e.FullName)); continue; }
                    string dst = Path.Combine(dataDir, e.FullName);
                    using (var src = e.Open())
                    using (var fs = new FileStream(dst + ".tmp", FileMode.Create, FileAccess.Write))
                        src.CopyTo(fs);
                    if (File.Exists(dst)) File.Delete(dst);
                    File.Move(dst + ".tmp", dst);
                    n++;
                }
            }
            Log("History backup restored: " + n + " files");
        }

        // ---------------------------------------------------------------- taken list (shared with your partner's hosted page)

        // share.json in the project root (never committed): {"repo":"owner/name","password":"...","auto":true}.
        // An empty repo is a dry run: the sealed list goes to data\taken-out.bin instead of GitHub.
        class ShareCfg { public string repo; public string password; public bool auto; }
        class TakenItem { public int id; public string h; public long u; public string k; }

        static readonly object shareLock = new object();          // share, sharePage and the status fields below
        static readonly object sharePublishLock = new object();   // one publish at a time
        static readonly AutoResetEvent shareWake = new AutoResetEvent(false);
        static ShareCfg share;
        static List<TakenItem> sharePage = new List<TakenItem>();  // typed-in listings and the plan, from the page
        static bool shareThread;
        static int shareLastPublished, shareLastAttempt, shareCount;
        static string shareLastHash, shareLastError;
        static bool sharePending;

        static string SharePath() { return Path.Combine(root, "share.json"); }
        static string ShareStatePath() { return Path.Combine(dataDir, "share-state.json"); }

        static bool ShareConfigured()
        {
            lock (shareLock) return share != null && !string.IsNullOrEmpty(share.password);
        }

        static bool ValidRepo(string repo)
        {
            return repo != null && repo.Length <= 200 && !repo.Contains("..")
                && System.Text.RegularExpressions.Regex.IsMatch(repo, "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$");
        }

        static void LoadShare()
        {
            try
            {
                ShareCfg sc = null;
                if (File.Exists(SharePath()))
                {
                    var d = NewSer().DeserializeObject(File.ReadAllText(SharePath())) as Dictionary<string, object>;
                    if (d != null)
                    {
                        sc = new ShareCfg();
                        sc.repo = d.ContainsKey("repo") ? Convert.ToString(d["repo"], CultureInfo.InvariantCulture).Trim() : "";
                        sc.password = d.ContainsKey("password") ? Convert.ToString(d["password"], CultureInfo.InvariantCulture) : "";
                        sc.auto = !(d.ContainsKey("auto") && d["auto"] is bool) || (bool)d["auto"];
                    }
                }
                // what was published last (so a restart doesn't push an unchanged list again)
                int at = 0; string hash = null, repo = null;
                if (File.Exists(ShareStatePath()))
                {
                    var s = NewSer().DeserializeObject(File.ReadAllText(ShareStatePath())) as Dictionary<string, object>;
                    if (s != null)
                    {
                        if (s.ContainsKey("at")) at = (int)L(s["at"]);
                        hash = s.ContainsKey("hash") ? s["hash"] as string : null;
                        repo = s.ContainsKey("repo") ? s["repo"] as string : null;
                    }
                }
                lock (shareLock)
                {
                    share = sc;
                    if (sc != null && (repo ?? "") == (sc.repo ?? "")) { shareLastPublished = at; shareLastHash = hash; }
                }
            }
            catch (Exception ex) { Log("share.json unreadable: " + Inner(ex)); }
        }

        static void SaveShareState(string repo, int at, string hash)
        {
            var d = new Dictionary<string, object> { { "repo", repo ?? "" }, { "at", at }, { "hash", hash } };
            File.WriteAllText(ShareStatePath(), NewSer().Serialize(d));
        }

        static void StartPublisher()
        {
            lock (shareLock)
            {
                if (shareThread) return;
                shareThread = true;
            }
            new Thread(ShareLoop) { IsBackground = true, Name = "share" }.Start();
        }

        static void ShareLoop()
        {
            shareWake.WaitOne(5000);
            while (running)
            {
                try { ShareTick(false); }
                catch (Exception ex) { lock (shareLock) shareLastError = Inner(ex); }
                shareWake.WaitOne(60000);
            }
        }

        static string Sha256Hex(string s)
        {
            using (var sha = SHA256.Create())
            {
                var b = sha.ComputeHash(Encoding.UTF8.GetBytes(s));
                var sb = new StringBuilder();
                foreach (var x in b) sb.Append(x.ToString("x2"));
                return sb.ToString();
            }
        }

        // Seconds left for a classic time-left code (24h listings), midpoints: same table as ledger.js.
        static int CodeLeft(long code)
        {
            return code == 1 ? 900 : code == 2 ? 4500 : code == 3 ? 25200 : code == 4 ? 64800 : 0;
        }

        // The taken list's items as JSON (sorted by id then house, no "at"), and how many:
        // every unsold auction in the AltLedger file (until it ran out + 24h to relist) plus the page's part.
        static string BuildTaken(int now, out int count)
        {
            var all = new List<TakenItem>();
            var led = Ledger() as Dictionary<string, object>;
            // a file the game is halfway through writing would hide listings: try again next time instead
            var files = led != null && led.ContainsKey("files") ? led["files"] as List<object> : null;
            if (files != null)
                foreach (var f in files)
                {
                    var fd = f as Dictionary<string, object>;
                    if (fd != null && fd.ContainsKey("error")) throw new Exception("AltLedger file unreadable right now: " + fd["error"]);
                }
            var chars = led != null && led.ContainsKey("chars") ? led["chars"] as Dictionary<string, object> : null;
            if (chars != null)
                foreach (var ckv in chars)
                {
                    var c = ckv.Value as Dictionary<string, object>;
                    var aucs = c != null && c.ContainsKey("auctions") ? c["auctions"] as Dictionary<string, object> : null;
                    if (aucs == null) continue;
                    foreach (var akv in aucs)
                    {
                        string hk = akv.Key == "Alliance" ? "a" : akv.Key == "Horde" ? "h" : akv.Key == "Neutral" ? "n" : null;
                        var block = akv.Value as Dictionary<string, object>;
                        if (hk == null || block == null || !block.ContainsKey("list")) continue;
                        long at = now;
                        try { if (block.ContainsKey("at")) at = L(block["at"]); } catch { }
                        IEnumerable<object> list = block["list"] as List<object>;
                        if (list == null)
                        {
                            var ld = block["list"] as Dictionary<string, object>;
                            list = ld != null ? (IEnumerable<object>)ld.Values : new object[0];
                        }
                        foreach (var e in list)
                        {
                            var a = e as Dictionary<string, object>;
                            if (a == null || !a.ContainsKey("id")) continue;
                            try
                            {
                                if (a.ContainsKey("status") && L(a["status"]) == 1) continue; // sold
                                int id = (int)L(a["id"]);
                                if (id <= 0) continue;
                                long left = a.ContainsKey("timeLeft") ? L(a["timeLeft"]) : a.ContainsKey("timeLeftCode") ? CodeLeft(L(a["timeLeftCode"])) : 0;
                                all.Add(new TakenItem { id = id, h = hk, u = at + left + 86400, k = "l" });
                            }
                            catch { }
                        }
                    }
                }
            lock (shareLock) all.AddRange(sharePage);

            // one entry per id@house: the latest until wins, a listing beats a plan line on a tie
            var best = new Dictionary<string, TakenItem>();
            foreach (var t in all)
            {
                if (t.u <= now) continue;
                string k = t.id.ToString(CultureInfo.InvariantCulture) + "@" + t.h;
                TakenItem cur;
                if (!best.TryGetValue(k, out cur) || t.u > cur.u || (t.u == cur.u && t.k == "l" && cur.k != "l")) best[k] = t;
            }
            var sorted = best.Values.OrderBy(t => t.id).ThenBy(t => t.h, StringComparer.Ordinal).ToList();
            var sb = new StringBuilder("[");
            foreach (var t in sorted)
            {
                if (sb.Length > 1) sb.Append(',');
                sb.Append("{\"id\":").Append(t.id.ToString(CultureInfo.InvariantCulture))
                  .Append(",\"h\":\"").Append(t.h).Append("\",\"u\":").Append(t.u.ToString(CultureInfo.InvariantCulture))
                  .Append(",\"k\":\"").Append(t.k).Append("\"}");
            }
            sb.Append(']');
            count = sorted.Count;
            return sb.ToString();
        }

        static string TakenDoc(int now, string itemsJson)
        {
            return "{\"v\":1,\"at\":" + now.ToString(CultureInfo.InvariantCulture) + ",\"items\":" + itemsJson + "}";
        }

        // Rebuilds the list and publishes it when it changed (at most every 5 minutes, and only with auto on),
        // or always when forced (the page's "publish now").
        static void ShareTick(bool force)
        {
            lock (sharePublishLock)
            {
                ShareCfg sc;
                lock (shareLock) sc = share;
                if (sc == null || string.IsNullOrEmpty(sc.password)) return;
                int now = Unix(DateTime.UtcNow);
                int count;
                string itemsJson = BuildTaken(now, out count);
                string hash = Sha256Hex(itemsJson);
                bool changed; int lastPub, lastTry;
                lock (shareLock)
                {
                    changed = hash != shareLastHash;
                    sharePending = changed;
                    shareCount = count;
                    lastPub = shareLastPublished;
                    lastTry = shareLastAttempt;
                }
                bool due = force || (sc.auto && changed && now - lastPub >= 300 && now - lastTry >= 300);
                if (!due) return;
                lock (shareLock) shareLastAttempt = now;
                byte[] blob = ShareCrypto.Seal(ShareCrypto.DeriveKey(sc.password), Encoding.UTF8.GetBytes(TakenDoc(now, itemsJson)));
                bool dry = string.IsNullOrEmpty(sc.repo);
                try
                {
                    if (dry) File.WriteAllBytes(Path.Combine(dataDir, "taken-out.bin"), blob);
                    else PushTaken(sc.repo, blob);
                    lock (shareLock)
                    {
                        shareLastPublished = now;
                        shareLastHash = hash;
                        sharePending = false;
                        shareLastError = null;
                    }
                    SaveShareState(sc.repo, now, hash);
                    Log("Shared taken list: " + count + " items" + (dry ? " (dry run, saved as data\\taken-out.bin)" : ""));
                }
                catch (Exception ex)
                {
                    string msg = Inner(ex);
                    lock (shareLock) shareLastError = msg;
                    Log("Share failed: " + msg);
                }
            }
        }

        // shared/taken.bin on the repo's main branch through the GitHub Contents API, signed in as GitHub Desktop is.
        static void PushTaken(string repo, byte[] blob)
        {
            if (!ValidRepo(repo)) throw new Exception("The repository must look like owner/name.");
            string tok = GitHubCred.Token();
            if (string.IsNullOrEmpty(tok)) throw new Exception("No GitHub sign-in found: sign in to GitHub Desktop on this PC.");
            try
            {
                string url = "https://api.github.com/repos/" + repo + "/contents/shared/taken.bin";
                string sha = null;
                var get = new HttpRequestMessage(HttpMethod.Get, url + "?ref=main");
                GitHubHeaders(get, tok);
                var gr = http.SendAsync(get).Result;
                string gb = gr.Content.ReadAsStringAsync().Result;
                int gs = (int)gr.StatusCode;
                if (gs == 200)
                {
                    var gd = NewSer().DeserializeObject(gb) as Dictionary<string, object>;
                    sha = gd != null && gd.ContainsKey("sha") ? gd["sha"] as string : null;
                }
                else if (gs != 404) throw new Exception("HTTP " + gs + " " + GitHubError(gb));
                var body = new Dictionary<string, object> { { "message", "Update taken list" }, { "content", Convert.ToBase64String(blob) }, { "branch", "main" } };
                if (sha != null) body["sha"] = sha;
                // public commits: a generic name and the account's noreply address instead of its own name and email
                GitHubIdentity(tok);
                if (ghCommitEmail == null) throw new Exception("could not look up the GitHub account (GET /user), so nothing was committed");
                {
                    body["committer"] = new Dictionary<string, object> { { "name", ghCommitName }, { "email", ghCommitEmail } };
                    body["author"] = new Dictionary<string, object> { { "name", ghCommitName }, { "email", ghCommitEmail } };
                }
                var put = new HttpRequestMessage(HttpMethod.Put, url);
                GitHubHeaders(put, tok);
                put.Content = new StringContent(NewSer().Serialize(body), Encoding.UTF8, "application/json");
                var pr = http.SendAsync(put).Result;
                int ps = (int)pr.StatusCode;
                if (ps != 200 && ps != 201) throw new Exception("HTTP " + ps + " " + GitHubError(pr.Content.ReadAsStringAsync().Result));
            }
            finally { tok = null; }
        }

        // Who the taken-list commits are made as: "AH planner" with the signed-in account's noreply address.
        // Looked up before the first push of a server run (and again before the next one if that failed);
        // without it the commit is made with GitHub's defaults. Only touched under sharePublishLock.
        static string ghCommitName, ghCommitEmail;

        static void GitHubIdentity(string tok)
        {
            if (ghCommitEmail != null) return;
            try
            {
                var req = new HttpRequestMessage(HttpMethod.Get, "https://api.github.com/user");
                GitHubHeaders(req, tok);
                var r = http.SendAsync(req).Result;
                int st = (int)r.StatusCode;
                string b = r.Content.ReadAsStringAsync().Result;
                if (st != 200) { Log("GitHub account lookup: HTTP " + st + ", committing without a set author"); return; }
                var d = NewSer().DeserializeObject(b) as Dictionary<string, object>;
                long id = d != null && d.ContainsKey("id") ? L(d["id"]) : 0;
                string login = d != null && d.ContainsKey("login") ? d["login"] as string : null;
                if (id <= 0 || login == null || !System.Text.RegularExpressions.Regex.IsMatch(login, "^[A-Za-z0-9-]{1,39}$"))
                {
                    Log("GitHub account lookup: unexpected answer, committing without a set author");
                    return;
                }
                ghCommitName = "AH planner";
                ghCommitEmail = id.ToString(CultureInfo.InvariantCulture) + "+" + login + "@users.noreply.github.com";
            }
            catch (Exception ex) { Log("GitHub account lookup failed (" + Inner(ex) + "), committing without a set author"); }
        }

        static void GitHubHeaders(HttpRequestMessage req, string tok)
        {
            req.Headers.UserAgent.ParseAdd("forever-ah-dashboard");
            req.Headers.Accept.ParseAdd("application/vnd.github+json");
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", tok);
        }

        static string GitHubError(string body)
        {
            try
            {
                var d = NewSer().DeserializeObject(body) as Dictionary<string, object>;
                if (d != null && d.ContainsKey("message")) return Convert.ToString(d["message"], CultureInfo.InvariantCulture);
            }
            catch { }
            body = body ?? "";
            return body.Length > 150 ? body.Substring(0, 150) : body;
        }

        // What GET /api/share answers (never the password). Counts are rebuilt on every call.
        static Dictionary<string, object> ShareInfo()
        {
            ShareCfg sc;
            lock (shareLock) sc = share;
            bool configured = sc != null && !string.IsNullOrEmpty(sc.password);
            if (configured)
            {
                try
                {
                    int count;
                    string hash = Sha256Hex(BuildTaken(Unix(DateTime.UtcNow), out count));
                    lock (shareLock) { shareCount = count; sharePending = hash != shareLastHash; }
                }
                catch (Exception ex) { lock (shareLock) shareLastError = Inner(ex); }
            }
            lock (shareLock)
                return new Dictionary<string, object> {
                    { "configured", configured }, { "repo", sc != null ? (sc.repo ?? "") : "" }, { "auto", sc == null || sc.auto },
                    { "hasPassword", configured }, { "dryRun", configured && string.IsNullOrEmpty(sc.repo) },
                    { "lastPublished", shareLastPublished }, { "lastError", shareLastError },
                    { "count", configured ? shareCount : 0 }, { "pending", configured && sharePending }
                };
        }

        // POST bodies may only come from the dashboard's own page: any web page can send a POST to localhost.
        static bool LocalOrigin(string origin)
        {
            Uri u;
            if (!Uri.TryCreate(origin, UriKind.Absolute, out u)) return false;
            return (u.Host == "localhost" || u.Host == "127.0.0.1" || u.Host == "[::1]") && u.Port == cfg.Port;
        }

        // GET/POST /api/share and POST /api/taken (?publish=1 publishes right away).
        static void HandleShare(HttpListenerContext ctx, string path)
        {
            var req = ctx.Request;
            if (req.HttpMethod == "POST")
            {
                string origin = req.Headers["Origin"];
                if (!string.IsNullOrEmpty(origin) && !LocalOrigin(origin))
                {
                    ctx.Response.StatusCode = 403;
                    Json(ctx, new Dictionary<string, object> { { "error", "Only the dashboard page can change sharing." } });
                    return;
                }
                string text;
                using (var sr = new StreamReader(req.InputStream, Encoding.UTF8)) text = sr.ReadToEnd();
                if (text.Length > 2000000) throw new Exception("Request too large.");
                var d = NewSer().DeserializeObject(text) as Dictionary<string, object>;
                if (d == null) throw new Exception("A JSON object was expected.");
                if (path == "/api/share")
                {
                    string bad = ShareInputError(d);
                    if (bad != null)
                    {
                        ctx.Response.StatusCode = 400;
                        Json(ctx, new Dictionary<string, object> { { "error", bad } });
                        return;
                    }
                    SaveShareFromPage(d);
                }
                else
                {
                    SetPagePart(d);
                    if (req.QueryString["publish"] == "1")
                    {
                        if (!ShareConfigured()) throw new Exception("Sharing isn't set up yet.");
                        ShareTick(true);
                    }
                }
            }
            else if (path == "/api/taken")
            {
                ctx.Response.StatusCode = 405;
                Json(ctx, new Dictionary<string, object> { { "error", "POST only." } });
                return;
            }
            Json(ctx, ShareInfo());
        }

        // What's wrong with a POST /api/share body (answered with a 400), or null.
        static string ShareInputError(Dictionary<string, object> d)
        {
            string repo = d.ContainsKey("repo") && d["repo"] != null ? Convert.ToString(d["repo"], CultureInfo.InvariantCulture).Trim() : null;
            if (!string.IsNullOrEmpty(repo) && !ValidRepo(repo)) return "The repository must look like owner/name.";
            string pw = d.ContainsKey("password") && d["password"] != null ? Convert.ToString(d["password"], CultureInfo.InvariantCulture) : null;
            if (!string.IsNullOrEmpty(pw) && pw.Length < MinSitePassword)
                return "The password must be at least " + MinSitePassword + " characters. Not saved.";
            return null;
        }

        // {repo, password, auto}: an empty or missing password keeps the saved one; a missing repo or auto keeps theirs.
        static void SaveShareFromPage(Dictionary<string, object> d)
        {
            string repo = d.ContainsKey("repo") && d["repo"] != null ? Convert.ToString(d["repo"], CultureInfo.InvariantCulture).Trim() : null;
            if (!string.IsNullOrEmpty(repo) && !ValidRepo(repo)) throw new Exception("The repository must look like owner/name.");
            string pw = d.ContainsKey("password") && d["password"] != null ? Convert.ToString(d["password"], CultureInfo.InvariantCulture) : null;
            if (!string.IsNullOrEmpty(pw) && pw.Length < MinSitePassword) throw new Exception("The password must be at least " + MinSitePassword + " characters.");
            ShareCfg old;
            lock (shareLock) old = share;
            var sc = new ShareCfg();
            sc.repo = repo != null ? repo : (old != null ? (old.repo ?? "") : "");
            sc.password = !string.IsNullOrEmpty(pw) ? pw : (old != null ? (old.password ?? "") : "");
            sc.auto = d.ContainsKey("auto") && d["auto"] is bool ? (bool)d["auto"] : (old == null || old.auto);
            var file = new Dictionary<string, object> { { "repo", sc.repo }, { "password", sc.password }, { "auto", sc.auto } };
            File.WriteAllText(SharePath(), NewSer().Serialize(file));
            bool newTarget = old == null || old.repo != sc.repo || old.password != sc.password;
            lock (shareLock)
            {
                share = sc;
                // a new repo or password: publish again soon
                if (newTarget) { shareLastHash = null; shareLastPublished = 0; shareLastAttempt = 0; shareLastError = null; }
            }
            if (ShareConfigured() && !cfg.Demo) { StartPublisher(); shareWake.Set(); }
        }

        // {items:[{id,h,u,k}]} from the owner's page: typed-in listings (k "l") and the current plan (k "p").
        static void SetPagePart(Dictionary<string, object> d)
        {
            var list = new List<TakenItem>();
            object raw = d.ContainsKey("items") ? d["items"] : null;
            var arr = raw as object[];
            if (arr == null) { var al = raw as System.Collections.ArrayList; if (al != null) arr = al.ToArray(); }
            if (arr != null)
                foreach (var o in arr)
                {
                    var e = o as Dictionary<string, object>;
                    if (e == null) continue;
                    try
                    {
                        int id = (int)L(e["id"]);
                        string h = e["h"] as string;
                        long u = L(e["u"]);
                        string k = e.ContainsKey("k") ? e["k"] as string : "p";
                        if (id <= 0 || u <= 0 || (h != "a" && h != "n" && h != "h") || (k != "l" && k != "p")) continue;
                        list.Add(new TakenItem { id = id, h = h, u = u, k = k });
                    }
                    catch { }
                    if (list.Count >= 5000) break;
                }
            lock (shareLock) sharePage = list;
        }

        // Test hook: the taken list the publisher would seal right now from the AltLedger file alone
        // (no page part), without starting anything. Uses rootDir's config.json only for WowPath.
        public static string BuildTakenForTest(string rootDir)
        {
            if (cfg == null) { root = rootDir; cfg = LoadExportConfig(rootDir); }
            int now = Unix(DateTime.UtcNow);
            int count;
            return TakenDoc(now, BuildTaken(now, out count));
        }

        // Test hook: one forced publish in dry-run mode (empty repo, so never the network) into dataDirForTest\taken-out.bin.
        public static string ShareDryRunForTest(string rootDir, string dataDirForTest, string password)
        {
            if (cfg == null) { root = rootDir; cfg = LoadExportConfig(rootDir); }
            dataDir = dataDirForTest;
            lock (shareLock) share = new ShareCfg { repo = "", password = password, auto = true };
            ShareTick(true);
            return NewSer().Serialize(ShareInfo());
        }
    }

    // ------------------------------------------------------------------ share encryption

    // The hosted site's format, matched by the page's WebCrypto code: PBKDF2-HMAC-SHA256 over a fixed salt
    // (150,000 rounds, 64 bytes: AES key then HMAC key); blob = iv(16) || AES-256-CBC(gzip(plain)) || HMAC-SHA256(iv || ct).
    public static class ShareCrypto
    {
        public const int Iterations = 150000;
        static readonly object cacheLock = new object();
        static string cachedPassword;
        static byte[] cachedKey;

        // first 16 bytes of SHA-256("forever-ah-share/v1")
        public static byte[] Salt()
        {
            using (var sha = SHA256.Create())
            {
                byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes("forever-ah-share/v1"));
                byte[] s = new byte[16];
                Array.Copy(h, s, 16);
                return s;
            }
        }

        // 64 bytes; cached for the last password (deriving takes a noticeable fraction of a second).
        public static byte[] DeriveKey(string password)
        {
            if (password == null) throw new ArgumentNullException("password");
            lock (cacheLock)
            {
                if (cachedKey != null && cachedPassword == password) return (byte[])cachedKey.Clone();
                byte[] key;
                using (var kdf = new Rfc2898DeriveBytes(Encoding.UTF8.GetBytes(password), Salt(), Iterations, HashAlgorithmName.SHA256))
                    key = kdf.GetBytes(64);
                cachedPassword = password;
                cachedKey = key;
                return (byte[])key.Clone();
            }
        }

        static byte[] Half(byte[] key, int offset)
        {
            if (key == null || key.Length != 64) throw new ArgumentException("A 64-byte key is expected.");
            var b = new byte[32];
            Buffer.BlockCopy(key, offset, b, 0, 32);
            return b;
        }

        public static byte[] Seal(byte[] key, byte[] plain)
        {
            byte[] encKey = Half(key, 0), macKey = Half(key, 32);
            byte[] gz;
            using (var ms = new MemoryStream())
            {
                using (var z = new GZipStream(ms, CompressionLevel.Optimal, true)) z.Write(plain, 0, plain.Length);
                gz = ms.ToArray();
            }
            byte[] iv = new byte[16];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(iv);
            byte[] ct;
            using (var aes = Aes.Create())
            {
                aes.KeySize = 256; aes.Mode = CipherMode.CBC; aes.Padding = PaddingMode.PKCS7;
                aes.Key = encKey; aes.IV = iv;
                using (var enc = aes.CreateEncryptor()) ct = enc.TransformFinalBlock(gz, 0, gz.Length);
            }
            var blob = new byte[16 + ct.Length + 32];
            Buffer.BlockCopy(iv, 0, blob, 0, 16);
            Buffer.BlockCopy(ct, 0, blob, 16, ct.Length);
            byte[] mac;
            using (var hm = new HMACSHA256(macKey)) mac = hm.ComputeHash(blob, 0, 16 + ct.Length);
            Buffer.BlockCopy(mac, 0, blob, 16 + ct.Length, 32);
            return blob;
        }

        // The reverse of Seal: checks the MAC first (constant time), then decrypts and unzips.
        public static byte[] Open(byte[] key, byte[] blob)
        {
            byte[] encKey = Half(key, 0), macKey = Half(key, 32);
            if (blob == null || blob.Length < 64 || (blob.Length - 48) % 16 != 0) throw new CryptographicException("Not a sealed file.");
            int ctLen = blob.Length - 48;
            byte[] mac;
            using (var hm = new HMACSHA256(macKey)) mac = hm.ComputeHash(blob, 0, 16 + ctLen);
            int diff = 0;
            for (int i = 0; i < 32; i++) diff |= mac[i] ^ blob[16 + ctLen + i];
            if (diff != 0) throw new CryptographicException("Wrong password or damaged file.");
            byte[] iv = new byte[16];
            Buffer.BlockCopy(blob, 0, iv, 0, 16);
            byte[] gz;
            using (var aes = Aes.Create())
            {
                aes.KeySize = 256; aes.Mode = CipherMode.CBC; aes.Padding = PaddingMode.PKCS7;
                aes.Key = encKey; aes.IV = iv;
                using (var dec = aes.CreateDecryptor()) gz = dec.TransformFinalBlock(blob, 16, ctLen);
            }
            using (var src = new MemoryStream(gz))
            using (var z = new GZipStream(src, CompressionMode.Decompress))
            using (var dst = new MemoryStream())
            {
                z.CopyTo(dst);
                return dst.ToArray();
            }
        }
    }

    // ------------------------------------------------------------------ GitHub sign-in

    // The token GitHub Desktop keeps in Windows Credential Manager. Read only when the taken list is pushed,
    // held in a local variable, never logged, saved or returned to the page.
    static class GitHubCred
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct CREDENTIAL
        {
            public int Flags;
            public int Type;
            public IntPtr TargetName;
            public IntPtr Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public int CredentialBlobSize;
            public IntPtr CredentialBlob;
            public int Persist;
            public int AttributeCount;
            public IntPtr Attributes;
            public IntPtr TargetAlias;
            public IntPtr UserName;
        }

        [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CredEnumerate(string filter, int flags, out int count, out IntPtr credentials);

        [DllImport("advapi32.dll")]
        static extern void CredFree(IntPtr buffer);

        public static string Token()
        {
            int count;
            IntPtr list;
            if (!CredEnumerate("GitHub - https://api.github.com/*", 0, out count, out list)) return null;
            try
            {
                for (int i = 0; i < count; i++)
                {
                    IntPtr p = Marshal.ReadIntPtr(list, i * IntPtr.Size);
                    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
                    if (c.CredentialBlob == IntPtr.Zero || c.CredentialBlobSize <= 0) continue;
                    var b = new byte[c.CredentialBlobSize];
                    Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
                    // GitHub Desktop stores UTF-8; some tools store UTF-16
                    string s = b.Length > 1 && b[1] == 0 ? Encoding.Unicode.GetString(b) : Encoding.UTF8.GetString(b);
                    Array.Clear(b, 0, b.Length);
                    s = s.Trim('\0', ' ', '\r', '\n');
                    if (s.Length > 0) return s;
                }
            }
            finally { CredFree(list); }
            return null;
        }
    }

    // ------------------------------------------------------------------ demo market simulator

    // Generates believable-looking fake auctions so the dashboard can be explored before
    // API credentials exist. Item ids start at 900001 so they never match real items.
    public class Demo
    {
        public List<ItemMeta> Items = new List<ItemMeta>();
        Random rnd = new Random(7);
        long nextId = 1;
        class Live { public long Id; public int Item; public long Unit; public int Qty; public int ExpireTs; }
        Dictionary<string, List<Live>> live = new Dictionary<string, List<Live>>();
        Dictionary<int, long> basePrice = new Dictionary<int, long>();
        Dictionary<int, double[]> factionMul = new Dictionary<int, double[]>(); // a, h, n
        Dictionary<int, double> demand = new Dictionary<int, double>();

        public Demo(Config cfg)
        {
            // name, quality, class, base price (copper), vendor sell, kind
            // kind: 0 normal, 1 alliance-only supply, 2 horde-only supply, 3 alliance-cheap, 4 horde-cheap, 5 neutral-premium
            object[][] defs = {
                new object[] { "Black Lotus", "RARE", "Trade Goods", 1450000L, 0L, 0 },
                new object[] { "Arcanite Bar", "UNCOMMON", "Trade Goods", 820000L, 0L, 3 },
                new object[] { "Runecloth", "COMMON", "Trade Goods", 2200L, 400L, 4 },
                new object[] { "Thorium Ore", "COMMON", "Trade Goods", 4800L, 625L, 0 },
                new object[] { "Mageweave Cloth", "COMMON", "Trade Goods", 1300L, 250L, 3 },
                new object[] { "Elemental Fire", "COMMON", "Trade Goods", 21000L, 1000L, 5 },
                new object[] { "Essence of Undeath", "UNCOMMON", "Trade Goods", 52000L, 1250L, 2 },
                new object[] { "Large Brilliant Shard", "RARE", "Trade Goods", 98000L, 0L, 4 },
                new object[] { "Major Healing Potion", "COMMON", "Consumable", 17000L, 1000L, 0 },
                new object[] { "Greater Fire Protection Potion", "COMMON", "Consumable", 64000L, 0L, 5 },
                new object[] { "Swiftthistle", "COMMON", "Trade Goods", 3100L, 15L, 1 },
                new object[] { "Plaguebloom", "COMMON", "Trade Goods", 9200L, 250L, 0 },
                new object[] { "Dreamfoil", "COMMON", "Trade Goods", 7400L, 200L, 3 },
                new object[] { "Golden Pearl", "RARE", "Trade Goods", 210000L, 1250L, 0 },
                new object[] { "Righteous Orb", "UNCOMMON", "Trade Goods", 440000L, 0L, 2 },
                new object[] { "Formula: Enchant Weapon - Crusader", "RARE", "Recipe", 3600000L, 0L, 1 },
                new object[] { "Pattern: Mooncloth Robe", "RARE", "Recipe", 900000L, 0L, 2 },
                new object[] { "Savage Gladiator Chain", "EPIC", "Armor", 2600000L, 46000L, 5 },
                new object[] { "Hand of Justice", "RARE", "Armor", 1900000L, 30000L, 0 },
                new object[] { "Truesilver Bar", "UNCOMMON", "Trade Goods", 31000L, 1250L, 4 },
                new object[] { "Rugged Leather", "COMMON", "Trade Goods", 2600L, 375L, 0 },
                new object[] { "Heavy Silk Bandage", "COMMON", "Consumable", 1900L, 100L, 3 },
                new object[] { "Mithril Bar", "COMMON", "Trade Goods", 7600L, 500L, 4 },
                new object[] { "Felcloth", "UNCOMMON", "Trade Goods", 71000L, 1000L, 5 },
                new object[] { "Schematic: Gnomish Battle Chicken", "RARE", "Recipe", 380000L, 0L, 1 },
                new object[] { "Recipe: Flask of the Titans", "EPIC", "Recipe", 6200000L, 0L, 2 },
                new object[] { "Bloodvine", "UNCOMMON", "Trade Goods", 150000L, 0L, 0 },
                new object[] { "Nightfin Soup", "COMMON", "Consumable", 3600L, 150L, 0 },
                new object[] { "Copper Bar", "COMMON", "Trade Goods", 85L, 10L, 0 },
                new object[] { "Linen Cloth", "COMMON", "Trade Goods", 40L, 13L, 0 }
            };
            int id = 900001;
            foreach (var d in defs)
            {
                var m = new ItemMeta { id = id, name = (string)d[0], quality = (string)d[1], cls = (string)d[2], sell = (long)d[4], level = 50, reqLevel = 0 };
                Items.Add(m);
                basePrice[id] = (long)d[3];
                int kind = (int)d[5];
                double[] mul = new double[] { 1.0, 1.0, 1.12 };
                if (kind == 1) mul = new double[] { 1.0, 0, 1.45 };
                if (kind == 2) mul = new double[] { 0, 1.0, 1.4 };
                if (kind == 3) mul = new double[] { 0.78, 1.08, 1.05 };
                if (kind == 4) mul = new double[] { 1.1, 0.74, 1.02 };
                if (kind == 5) mul = new double[] { 1.0, 0.97, 1.55 };
                factionMul[id] = mul;
                demand[id] = 0.08 + rnd.NextDouble() * 0.25;
                id++;
            }
            live["a"] = new List<Live>(); live["h"] = new List<Live>(); live["n"] = new List<Live>();
        }

        int HouseIdx(string key) { return key == "a" ? 0 : key == "h" ? 1 : 2; }

        public List<RawAuction> Step(string key, int ts)
        {
            var list = live[key];
            int hi = HouseIdx(key);
            double hour = (ts / 3600) % 24;
            double wave = 1 + 0.06 * Math.Sin(ts / 86400.0 * 2 * Math.PI * 0.35) + 0.03 * Math.Sin(hour / 24 * 2 * Math.PI);
            // buyers take the cheapest listings, expired ones fall off
            foreach (var m in Items)
            {
                if (factionMul[m.id][hi] == 0) continue;
                var mine = list.Where(l => l.Item == m.id).OrderBy(l => l.Unit).ToList();
                int buys = (int)Math.Round(mine.Count * demand[m.id] * (0.5 + rnd.NextDouble()));
                for (int i = 0; i < buys && i < mine.Count; i++) list.Remove(mine[i]);
            }
            list.RemoveAll(l => l.ExpireTs <= ts);
            // sellers post new auctions around the house's price
            foreach (var m in Items)
            {
                double mul = factionMul[m.id][hi];
                if (mul == 0) continue;
                long bp = (long)(basePrice[m.id] * mul * wave);
                int posts = rnd.Next(1, m.quality == "EPIC" || basePrice[m.id] > 1000000 ? 2 : 6);
                for (int i = 0; i < posts; i++)
                {
                    double noise = 0.85 + rnd.NextDouble() * 0.45;
                    int qty = basePrice[m.id] < 50000 ? new int[] { 1, 5, 10, 20, 20 }[rnd.Next(5)] : 1;
                    int dur = new int[] { 2, 8, 24, 48 }[rnd.Next(4)];
                    list.Add(new Live { Id = nextId++, Item = m.id, Unit = Math.Max(1, (long)(bp * noise)), Qty = qty, ExpireTs = ts + dur * 3600 });
                }
            }
            var raw = new List<RawAuction>();
            foreach (var l in list)
            {
                int left = l.ExpireTs - ts;
                int tl = left <= 1800 ? 0 : left <= 7200 ? 1 : left <= 43200 ? 2 : 3;
                raw.Add(new RawAuction { Id = l.Id, Item = l.Item, Unit = l.Unit, Qty = l.Qty, TimeLeft = tl });
            }
            return raw;
        }
    }
}
