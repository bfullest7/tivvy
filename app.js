/* Tivvy (formerly Sofari, Cue, Up Next, What to Watch): phone web app.
 *
 * Reads data/feed.json (built every couple of hours by pipeline/build_feed.py)
 * and shows rows of titles on the viewer's streaming services. Everything
 * personal (chosen services, thumbs) is stored only on this phone.
 */
(() => {
  "use strict";

  const IMG = "https://image.tmdb.org/t/p/";
  const STORE = { services: "wtw.services", thumbs: "wtw.thumbs", genres: "wtw.genres", filter: "wtw.filter", kind: "wtw.kind", watched: "wtw.watched", seen: "wtw.seen", because: "wtw.because", watchlist: "wtw.watchlist", refreshedTo: "wtw.refreshedTo", lastBackup: "wtw.lastBackup" };
  try { localStorage.removeItem("wtw.launchTiming"); } catch {} // the temporary launch timing log is gone
  const BACKUP_APP = "what-to-watch";
  const RESET_AFTER_MS = 2 * 60 * 1000; // away this long -> reopen at the main screen

  let feed = null;
  let myServices = [];
  let thumbs = {};
  let genrePrefs = {}; // genre -> 1 (like) or -1 (dislike), set in Settings
  let watched = {}; // id -> { title, type, at }: hidden from every row
  let watchlist = {}; // id -> { title, type, at }: shown in "Your watchlist"
  let filter = "all";
  let kind = "all"; // "all", "tv" or "movie"
  let lastCardRow = null; // home row of the title last opened, kept still when "Your library" changes height
  let libTab = "list"; // which pill the "Your library" row shows: "list" (Watchlist), "liked" or "watched"

  const $ = (sel) => document.querySelector(sel);
  /* No orphans: the last two words always share a line (joined by a no-break space), so a
     heading that wraps never leaves one word on its own ("…of Hill / House" becomes "…of / Hill House"). */
  const noOrphan = (s) => String(s ?? "").replace(/ (\S+)\s*$/, "\u00a0$1");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------------------------------------------------------------- storage
  function load(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode etc. */ }
  }

  // ---------------------------------------------------------------- helpers
  const svcInfo = (k) => feed.services.find((s) => s.key === k);
  const activeServices = () => (filter === "all" ? myServices : [filter]);
  const onMyServices = (t) => t && t.services.some((s) => activeServices().includes(s));
  const rightKind = (t) => kind === "all" || t.type === kind;
  /* Watched, unless it's a series whose newest season premiered after it was marked watched:
     then it counts as unwatched again, so the new season shows up in the rows. */
  const isWatched = (t) => {
    const w = watched[t.id];
    if (!w) return false;
    const newSeason = t.type === "tv" && t.latest_air;
    const today = new Date().toISOString().slice(0, 10);
    return !(newSeason && w.at && newSeason > w.at.slice(0, 10) && newSeason <= today);
  };
  // Rows leave out watched titles and "Not for me" titles (Your watchlist, Netflix Top 10 and search keep them)
  const visible = (t) => onMyServices(t) && rightKind(t) && !isWatched(t) && !(thumbs[t.id]?.v < 0);
  /* Saved titles that are no longer on your services, or no longer in the data at all,
     stay in Your library (dimmed, with a note). A title gone from the data is rebuilt
     from what was saved with it: name, type, poster, year and genres. */
  const ghosts = {};
  function titleOf(id) {
    if (feed.titles[id]) return feed.titles[id];
    const recs = [watchlist[id], thumbs[id], watched[id]].filter(Boolean);
    if (recs.length) {
      const r = recs.find((x) => x.poster) || recs[0];
      ghosts[id] = { id, title: r.title, type: r.type, poster: r.poster || null, year: r.year || null, was: r.services || [],
        services: [], genres: thumbs[id]?.genres || r.genres || [], recs: thumbs[id]?.recs || [], scores: {}, gone: true };
    }
    return ghosts[id] || null; // kept after un-saving, so its screen can still be shown
  }
  const offServices = (t) => !t.services.some((s) => myServices.includes(s));
  const inLibrary = (id) => !!(watchlist[id] || thumbs[id]?.v > 0 || watched[id]);
  // The services a saved title was on while it was on yours (older saves didn't record them)
  const savedServices = (id) => [watchlist[id], thumbs[id], watched[id]].find((r) => r?.services?.length)?.services || [];
  /* A saved title that was on your services and isn't any more (or is gone from the data).
     Older saves didn't record the services, so they count as having been on yours.
     A title saved from search that was never on your services isn't marked. */
  const isAway = (t) => offServices(t) && inLibrary(t.id)
    && (t.gone || !savedServices(t.id).length || savedServices(t.id).some((s) => myServices.includes(s)));
  /* Genres disliked in Profile: in every row (not Your library or the Netflix Top 10), titles
     in a disliked genre move behind all the others, keeping each row's own order otherwise.
     A liked genre wins: a title with both stays put. Thumbs on single titles don't count here. */
  const genreSunk = (t) => (t.genres || []).some((g) => genrePrefs[g] === -1) && !(t.genres || []).some((g) => genrePrefs[g] === 1);
  const sinkDisliked = (items) => [...items.filter((t) => !genreSunk(t)), ...items.filter(genreSunk)];
  /* Rotation: titles you keep passing over on the home rows slowly make room for others.
     Counted separately for each row: a poster counts as seen in its row once per day when
     it's mostly on screen for about a second, and only moves in the rows you've seen it in.
     From the 3rd day seen (config.json rotation), every title (liked and saved ones too: they
     live in Your library) moves down 5 places for each day after the 2nd. It only changes
     when the rows are drawn (the count for today isn't used until tomorrow), and resets after
     14 days unseen in that row. Your library and the Netflix Top 10 aren't affected. */
  let seen = {}; // "row|id" -> { n: days seen in that row, d: last day seen (YYYY-MM-DD) }
  // The "Because you liked…" row counts separately for each title it's about ("because:<id>"),
  // so passing over a title in one favorite's row doesn't move it down in another's.
  let becauseKey = "because";
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const rot = () => ({ start_day: 3, places_per_day: 5, reset_days: 14, ...(feed?.rotation || {}) });
  const daysSince = (day) => (new Date(today()) - new Date(day)) / 86400000;
  function rotationPenalty(row, id) {
    const r = seen[`${row}|${id}`];
    if (!r || !r.n) return 0;
    if (daysSince(r.d) >= rot().reset_days) return 0; // not seen for 2 weeks: back to normal
    const before = r.d === today() ? r.n - 1 : r.n; // days seen before today
    return Math.max(0, before - (rot().start_day - 2)) * rot().places_per_day;
  }
  function rotate(items, row) { // move each passed-over title down by its penalty, keeping everything else in order
    // a title moved down goes behind the one already in that spot
    return items.map((t, i) => { const p = rotationPenalty(row, t.id); return { t, k: i + p + (p ? 0.5 : 0) }; }).sort((a, b) => a.k - b.k).map((x) => x.t);
  }
  function markSeen(row, id) {
    const key = `${row}|${id}`, r = seen[key] || { n: 0 };
    if (r.d === today()) return;
    if (r.d && daysSince(r.d) >= rot().reset_days) r.n = 0; // starting fresh after 2 weeks away
    seen[key] = { n: r.n + 1, d: today() };
    save(STORE.seen, seen);
  }
  // Watch the home rows' posters: one second mostly on screen, with nothing open on top, counts as seen today
  let seenObserver = null;
  const seenTimers = new Map();
  function watchSeen() {
    if (!("IntersectionObserver" in window)) return;
    seenObserver?.disconnect();
    seenTimers.forEach(clearTimeout); seenTimers.clear();
    seenObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = e.target.dataset.id, shown = e.target.closest("section.row")?.dataset.row;
        const row = shown === "because" ? becauseKey : shown;
        if (e.isIntersecting) {
          if (!seenTimers.has(e.target)) seenTimers.set(e.target, setTimeout(() => {
            seenTimers.delete(e.target);
            if (!document.hidden && !document.querySelector("dialog[open]") && row) markSeen(row, id);
          }, 1000));
        } else { clearTimeout(seenTimers.get(e.target)); seenTimers.delete(e.target); }
      }
    }, { threshold: 0.6 });
    for (const c of document.querySelectorAll('#rows section.row:not([data-row="watchlist"]):not([data-row="netflix"]) .scroller > .card')) seenObserver.observe(c);
  }
  function tidySeen() { // forget titles not seen for over 2 weeks
    let changed = false;
    // (also drops counts from before they were kept per row: those had no "row|" in the key)
    for (const [key, r] of Object.entries(seen)) if (!key.includes("|") || !r.d || daysSince(r.d) >= rot().reset_days) { delete seen[key]; changed = true; }
    if (changed) save(STORE.seen, seen);
  }
  const kindWord = () => (kind === "tv" ? "TV shows" : kind === "movie" ? "movies" : "titles");
  const fmtCount = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K" : String(n));
  const fmtDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });

  function timeAgo(iso) {
    if (!iso) return "";
    const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
    if (mins < 2) return "just now";
    if (mins < 60) return `${mins} min ago`;
    const h = Math.round(mins / 60);
    if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
    const d = Math.round(h / 24);
    return `${d} day${d === 1 ? "" : "s"} ago`;
  }

  // ---------------------------------------------------------------- ranking
  const hasTaste = () => Object.keys(thumbs).length > 0 || Object.keys(genrePrefs).length > 0;
  const GENRE_PREF_VOTES = 2; // a genre set in Settings counts like two title thumbs
  /* A liked title's genres count less the more common the genre is, so liking one drama
     doesn't fill Top Picks with dramas: each counts (1 - share of titles in it)^3, about
     25% for Drama, 45% for Comedy, 60% for Crime and nearly fully for rarer genres. */
  const COMMON_GENRE_SOFTENING = 3;
  let genreShareCache = null;
  function genreShare(g) {
    if (!genreShareCache || genreShareCache.feed !== feed) {
      const all = Object.values(feed.titles), counts = {};
      for (const t of all) for (const x of t.genres || []) counts[x] = (counts[x] || 0) + 1;
      genreShareCache = { feed, share: Object.fromEntries(Object.entries(counts).map(([x, c]) => [x, c / all.length])) };
    }
    return genreShareCache.share[g] || 0;
  }

  /* "Your taste" score, 0-100 (50 = neutral), or null with no thumbs and no
   * genre likes.
   * - Genres: each liked title raises its genres (common genres like Drama less, see
   *   COMMON_GENRE_SOFTENING); a genre liked or disliked in
   *   Settings counts as a stronger vote (smoothed either way). A title marked
   *   Not for me doesn't touch genres: it's usually about that title, not about
   *   all dramas (the genre 👎 in Settings is for that).
   * - "More like this": titles TMDB recommends from a liked title get a boost,
   *   and from a disliked title get a drop. */
  function tasteModel() {
    if (!hasTaste()) return null;
    const aff = {}, n = {};
    const recs = {};
    for (const r of Object.values(thumbs)) {
      if (r.v > 0) for (const g of r.genres || []) { aff[g] = (aff[g] || 0) + (1 - genreShare(g)) ** COMMON_GENRE_SOFTENING; n[g] = (n[g] || 0) + 1; }
      for (const id of r.recs || []) recs[id] = (recs[id] || 0) + r.v;
    }
    for (const [g, v] of Object.entries(genrePrefs)) {
      aff[g] = (aff[g] || 0) + v * GENRE_PREF_VOTES;
      n[g] = (n[g] || 0) + GENRE_PREF_VOTES;
    }
    const score = (t) => {
      const gs = t.genres || [];
      // Sum (not average) so one strongly liked genre is enough to lift a title.
      const genre = Math.max(-1, Math.min(1, gs.reduce((sum, g) => sum + (aff[g] || 0) / ((n[g] || 0) + 1), 0)));
      const rec = Math.max(-1, Math.min(1, (recs[t.id] || 0) / 2));
      return Math.max(0, Math.min(100, 50 + 45 * genre + 25 * rec));
    };
    // What drove the taste score, for "Why this pick"
    score.explain = (t) => {
      const gs = t.genres || [];
      const similar = (v) => Object.values(thumbs).filter((r) => r.v === v && (r.recs || []).includes(t.id)).map((r) => r.title);
      return {
        likedGenres: gs.filter((g) => (aff[g] || 0) > 0),
        dislikedGenres: gs.filter((g) => (aff[g] || 0) < 0),
        likedSimilar: similar(1),
        dislikedSimilar: similar(-1),
      };
    };
    return score;
  }

  /* "New & recent" (0-100): full credit for titles released or premiered in
   * the last 3 months, fading steadily to 0 at 3 years (config.json). A new
   * season of an older show counts a quarter. Arriving on a service in the
   * last 30 days counts fully. */
  // Curve from config.json (row_tilt): full credit for recency_full_days, then a
  // steady fade to 0 at recency_zero_days. Defaults: 3 months and 3 years.
  const recentFullDays = () => (feed.row_tilt || {}).recency_full_days ?? 90;
  const recentZeroDays = () => (feed.row_tilt || {}).recency_zero_days ?? 3 * 365;
  // a new season of an older show counts this fraction of a brand-new title
  const seasonCredit = () => (feed.row_tilt || {}).recency_season_credit ?? 0.25;
  // an older title (past the fade, e.g. Heathers) newly arriving on a service counts this
  // fraction, so it shows in "New on your services" without outranking new releases elsewhere
  const oldArrivalCredit = () => (feed.row_tilt || {}).recency_old_arrival_credit ?? 0.25;
  function ageScore(iso) {
    if (!iso) return 0;
    const days = (Date.now() - new Date(iso + "T12:00:00").getTime()) / 86400000;
    if (days < 0) return 0;
    const full = recentFullDays(), zero = recentZeroDays();
    if (days <= full) return 100;
    return Math.max(0, 100 * (1 - (days - full) / (zero - full)));
  }
  function recency(t) {
    const parts = {
      release: ageScore(t.release),
      season: t.type === "tv" && t.latest_air !== t.release ? seasonCredit() * ageScore(t.latest_air) : 0,
      arrival: (t.scores.fresh || 0) * (ageScore(t.type === "tv" ? t.latest_air || t.release : t.release) > 0 ? 1 : oldArrivalCredit()),
    };
    const top = Object.keys(parts).reduce((a, b) => (parts[b] > parts[a] ? b : a));
    return { score: Math.round(parts[top] * 10) / 10, why: top };
  }
  /* Trending score: TMDB trending and Trakt watchers blended by config.json
   * (TMDB's broader audience counts more). */
  function trendScore(t) {
    const p = t.trend_parts;
    if (!p) return t.scores.buzz || 0;
    const share = (feed.row_tilt || {}).trending_tmdb_share ?? 0.7;
    return share * p.tmdb + (1 - share) * p.trakt;
  }
  const signalScores = (t, taste) => ({ ...t.scores, buzz: trendScore(t), fresh: recency(t).score, taste: taste ? taste(t) : null });

  /* Each signal's score, its weight for this title (after skipping missing
   * signals), and the points it adds to the match score. */
  function breakdown(t, taste) {
    const w = feed.weights;
    const scores = signalScores(t, taste);
    const present = Object.keys(w).filter((k) => scores[k] !== null && scores[k] !== undefined);
    const wsum = present.reduce((s, k) => s + w[k], 0) || 1;
    const parts = Object.keys(w).map((k) => {
      const has = present.includes(k);
      const weight = has ? w[k] / wsum : 0;
      return { k, score: has ? scores[k] : null, weight, pts: has ? scores[k] * weight : 0 };
    });
    return { parts, total: parts.reduce((s, p) => s + p.pts, 0) };
  }

  /* Weighted average of the signals a title has. Missing signals (no IMDb
   * rating, no critic score, no thumbs yet) are left out and the remaining
   * weights are scaled up to fill the gap. */
  function pickScore(t, taste) {
    const w = feed.weights;
    const parts = signalScores(t, taste);
    let sum = 0, wsum = 0;
    for (const k of Object.keys(w)) {
      const v = parts[k];
      if (v === null || v === undefined) continue;
      sum += w[k] * v; wsum += w[k];
    }
    return wsum ? sum / wsum : 0;
  }

  // Top Picks only includes titles with this many IMDb votes (none = no rating yet)
  const picksMinVotes = () => (feed.row_tilt || {}).top_picks_min_imdb_votes ?? 5000;
  function topPicks() {
    const taste = tasteModel();
    const min = picksMinVotes();
    const ranked = Object.values(feed.titles)
      .filter((t) => visible(t) && (t.imdb_votes || 0) >= min)
      .map((t) => ({ t, s: pickScore(t, taste) }))
      .sort((a, b) => b.s - a.s);
    return newFirst(sinkDisliked(rotate(ranked.map((x) => x.t), "picks")));
  }
  /* The first tiles of Top Picks are always new: the best-matching titles released (or with a
     new season) in the last 6 months move into the first 6 spots (config.json row_tilt
     picks_new_first, picks_new_months). Everything else keeps its order after them. Too few new
     titles (say, one service picked): the rest are filled as usual. */
  /* New seasons first: a show you liked or marked watched whose new season premiered in the last
     2 weeks (counted from the premiere date, config.json row_tilt new_season_days) goes to the
     front of Top Picks, newest premiere first, up to 3 (new_season_max), with a "New season" label.
     Rotation doesn't move them. It ends early if you mark it watched after the premiere. */
  let newSeasonIds = new Set();
  function newSeasons() {
    const tilt = feed.row_tilt || {};
    const days = tilt.new_season_days ?? 14, max = tilt.new_season_max ?? 3;
    const now = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
    return Object.values(feed.titles)
      .filter((t) => t.type === "tv" && t.latest_air && t.latest_air !== t.release && t.latest_air >= from && t.latest_air <= now
        && (thumbs[t.id]?.v > 0 || watched[t.id]) && visible(t))
      .sort((a, b) => b.latest_air.localeCompare(a.latest_air))
      .slice(0, max);
  }
  function newFirst(list) {
    const seasons = newSeasons();
    newSeasonIds = new Set(seasons.map((t) => t.id));
    list = list.filter((t) => !newSeasonIds.has(t.id));
    const tilt = feed.row_tilt || {};
    const lead = tilt.picks_new_first ?? 6, months = tilt.picks_new_months ?? 6;
    const from = new Date(Date.now() - months * 30.44 * 86400000).toISOString().slice(0, 10);
    const now = new Date().toISOString().slice(0, 10);
    const isNew = (t) => { const d = t.type === "tv" ? t.latest_air || t.release : t.release; return d && d >= from && d <= now; };
    const front = list.filter((t) => isNew(t) && !genreSunk(t)).slice(0, Math.max(0, lead - seasons.length));
    const picked = new Set(front.map((t) => t.id));
    return [...seasons, ...front, ...list.filter((t) => !picked.has(t.id))];
  }

  /* "Because you liked…" row, right below Your library. Similar titles (TMDB's recommendations
     and similar titles, both ways) to one title, best matches first. The title is one you liked
     ("Because you liked …") or, after those, one on your watchlist ("More like …"); it changes
     the first time the app is opened on a new day, to the next one with at least 6 similar
     titles you can see. With none, "Based on your favorites" pools them from all of those (needs 4).
     Nothing liked or saved, no row. */
  const BECAUSE_MIN = 6, POOL_MIN = 4;
  let moreBack = null; // id -> titles that list it as similar
  function similarTo(id) {
    if (!moreBack || moreBack.feed !== feed) {
      moreBack = { feed, map: {} };
      for (const t of Object.values(feed.titles)) for (const m of t.more || []) (moreBack.map[m] ||= []).push(t.id);
    }
    const own = feed.titles[id]?.more || thumbs[id]?.recs || [];
    return [...new Set([...own, ...(moreBack.map[id] || [])])].filter((x) => x !== id && !(thumbs[x]?.v > 0))
      .map((x) => feed.titles[x]).filter((t) => t && visible(t));
  }
  function becauseRow() {
    // Seeds: liked titles (newest first), then watchlist titles (newest first) that aren't
    // liked, disliked or watched. Watched titles only count if they're also liked.
    const byDate = (recs) => Object.entries(recs).sort((a, b) => (b[1].at || "").localeCompare(a[1].at || "")).map(([id]) => id);
    const liked = byDate(Object.fromEntries(Object.entries(thumbs).filter(([, r]) => r.v > 0)));
    const listed = byDate(watchlist).filter((id) => !thumbs[id] && !watched[id]);
    const seeds = [...liked, ...listed];
    if (!seeds.length) return null;
    const ok = seeds.filter((id) => similarTo(id).length >= BECAUSE_MIN);
    const taste = tasteModel();
    // Newer titles first: similar titles to an older favorite are mostly older, so newness counts
    // extra here, on a longer scale than New & recent (100 for this year, fading to 0 at 15 years),
    // so a 2020 movie still leads a 1994 one.
    const tilt = feed.row_tilt || {};
    const w = tilt.because_recency ?? 0.4, fadeYears = tilt.because_fade_years ?? 15;
    const newness = (t) => {
      const d = t.type === "tv" ? t.latest_air || t.release : t.release;
      const years = d ? (Date.now() - new Date(d + "T12:00:00").getTime()) / (365.25 * 86400000) : fadeYears;
      return Math.max(recency(t).score, 100 * Math.max(0, 1 - years / fadeYears));
    };
    // Genre 👎s don't sink titles here: you picked this title yourself, so its row shows what's
    // really similar to it (a 👎 on Comedy shouldn't bury the comedies like a comedy you saved).
    const ranked = (items, key) => { becauseKey = key; return rotate(items.map((t) => ({ t, s: (1 - w) * pickScore(t, taste) + w * newness(t) }))
      .sort((a, b) => b.s - a.s).map((x) => x.t), key); };
    if (!ok.length) {
      const pool = [...new Map(seeds.flatMap((id) => similarTo(id)).map((t) => [t.id, t])).values()];
      return pool.length >= POOL_MIN ? { title: "Based on your favorites", items: ranked(pool, "because:favorites") } : null;
    }
    let pick = load(STORE.because, {});
    if (pick.day !== today() || !ok.includes(pick.id)) { // a new day: the next title in line
      const prev = seeds.indexOf(pick.id);
      const next = ok.find((id) => seeds.indexOf(id) > prev) || ok[0];
      pick = { day: today(), id: pick.day === today() ? ok[0] : next };
      save(STORE.because, pick);
    }
    const name = feed.titles[pick.id]?.title || thumbs[pick.id]?.title || watchlist[pick.id]?.title;
    // never say "liked" about a title you've only saved
    return { title: liked.includes(pick.id) ? `Because you liked ${name}` : `More like ${name}`, items: ranked(similarTo(pick.id), `because:${pick.id}`) };
  }


  // ---------------------------------------------------------------- rows
  /* Genre rows: one or two rows from genres you like ("Crime picks for you"), different
     genres each day. Genres come from your 👍 in Profile, or else from titles you've liked
     (most liked first). Very broad genres (a third or more of all titles, e.g. Drama) are
     skipped when you like others. Ordered by your match score, like Top Picks, among titles
     with enough IMDb votes; rotation and variety across rows apply. */
  const GENRE_WORDS = { Documentary: "documentaries", Reality: "reality TV", Talk: "talk shows", Kids: "kids' titles", Soap: "soaps", "TV Movie": "TV movies", Western: "westerns", News: "news" };
  const genreWord = (g) => GENRE_WORDS[g] || g.toLowerCase();
  const genreKey = (g) => "g-" + g.toLowerCase().replace(/[^a-z]+/g, "-");
  function genreRowDefs() {
    let likes = Object.keys(genrePrefs).filter((g) => genrePrefs[g] > 0);
    if (!likes.length) {
      const n = {};
      for (const r of Object.values(thumbs)) if (r.v > 0) for (const g of r.genres || []) n[g] = (n[g] || 0) + 1;
      likes = Object.keys(n).sort((a, b) => n[b] - n[a] || a.localeCompare(b));
    } else likes.sort();
    likes = likes.filter((g) => !(genrePrefs[g] < 0));
    const specific = likes.filter((g) => genreShare(g) < 1 / 3);
    if (specific.length) likes = specific;
    const taste = tasteModel(), min = picksMinVotes();
    const rowsFor = likes.map((g) => ({ g, items: Object.values(feed.titles).filter((t) => visible(t) && (t.genres || []).includes(g) && (t.imdb_votes || 0) >= min) }))
      .filter((r) => r.items.length >= 8);
    if (!rowsFor.length) return [];
    const day = Math.floor(new Date(today()) / 86400000); // a different pair of genres each day
    const picked = [rowsFor[day % rowsFor.length], rowsFor[(day + 1) % rowsFor.length]].filter((r, i, a) => a.indexOf(r) === i);
    return picked.map(({ g, items }) => {
      const key = genreKey(g);
      const ranked = items.map((t) => ({ t, s: pickScore(t, taste) })).sort((a, b) => b.s - a.s).map((x) => x.t);
      return { key, title: `${g} picks for you`, source: `Highly rated ${genreWord(g)}, tuned to your likes`, items: sinkDisliked(rotate(ranked, key)), genre: g };
    });
  }
  /* Hidden gems in Top Picks: one at the 10th spot (the only one in the home row's 20), then
     every 10th from #30 on its "See all" page, a title
     critics and audiences rate very highly that isn't trending or widely watched, to mix things
     up. Only once you've liked something or picked genres. Never in a genre you 👎, never one
     you've liked, saved or marked Not for me. The #10 spot always holds a gem: a gem you keep
     seeing moves down the list of gems (like any title rotating), and the next one takes #10. */
  const GEM_EVERY = 10;
  const gemSpot = (n) => n === GEM_EVERY || (n >= 3 * GEM_EVERY && n % GEM_EVERY === 0); // #10, then #30, #40…
  let gemIds = new Set();
  function hiddenGems(exclude) {
    const pops = Object.values(feed.titles).map((t) => t.popularity || 0).sort((a, b) => a - b);
    const midPop = pops[Math.floor(pops.length / 2)] || 0;
    const gems = Object.values(feed.titles).filter((t) => {
      if (!visible(t) || exclude.has(t.id) || thumbs[t.id] || watchlist[t.id] || genreSunk(t)) return false;
      const sc = t.scores || {}, votes = t.imdb_votes || 0;
      const quality = sc.critic != null ? sc.audience >= 70 && sc.critic >= 85 : sc.audience >= 80;
      return quality && votes >= picksMinVotes() && votes <= 150000 && (sc.buzz || 0) < 15 && (t.popularity || 0) <= midPop * 1.5;
    }).sort((a, b) => ((b.scores.audience + (b.scores.critic ?? b.scores.audience)) - (a.scores.audience + (a.scores.critic ?? a.scores.audience))));
    return rotate(gems, "picks");
  }
  function addGems(picks) {
    gemIds = new Set();
    if (!Object.values(thumbs).some((r) => r.v > 0) && !Object.values(genrePrefs).some((v) => v > 0)) return picks;
    const gems = hiddenGems(new Set(picks.slice(0, GEM_EVERY - 1).map((t) => t.id)));
    if (!gems.length) return picks;
    const gemSet = new Set(gems.map((t) => t.id)), rest = picks.filter((t) => !gemSet.has(t.id)), out = [];
    let g = 0;
    for (const t of rest) {
      if (gemSpot(out.length + 1) && g < gems.length) { out.push(gems[g]); gemIds.add(gems[g].id); g++; }
      out.push(t);
    }
    return out;
  }

  function rowDefs() {
    const T = feed.titles;
    const from = (ids) => ids.map((id) => T[id]).filter(visible);
    // Audience and critics rows lean toward recent titles: score = (1 - w) x rating
    // + w x "New & recent", among titles with enough IMDb votes to be well known.
    const tilt = feed.row_tilt || { min_imdb_votes: 20000, audience_recency: 0.35, critics_recency: 0.35 };
    const tilted = (ids, key, w) => from(ids)
      .filter((t) => (t.imdb_votes || 0) >= tilt.min_imdb_votes && t.scores[key] != null)
      .map((t) => ({ t, s: (1 - w) * t.scores[key] + w * recency(t).score }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.t);
    const trendMin = tilt.trending_min_imdb_votes ?? 5000;
    const trendRecency = tilt.trending_recency ?? 0.25;
    const defs = [
      {
        key: "picks", title: "Top picks for you",
        source: "Highly rated and new, tuned to your likes",
        items: addGems(topPicks()),
      },
      { // always shown, right below Top Picks; its pills switch between Watchlist, Liked and Watched
        key: "watchlist", title: "Your library", library: true,
        items: libTitles(libTab),
      },
      ...(() => { const b = becauseRow(); return b ? [{ key: "because", title: b.title, source: "Similar shows and movies you might enjoy", items: b.items }] : []; })(),
      {
        key: "trending", title: "Trending now",
        source: "What people are watching right now",
        items: from(feed.rows.trending)
          .filter((t) => (t.imdb_votes || 0) >= trendMin)
          .map((t) => ({ t, s: (1 - trendRecency) * trendScore(t) + trendRecency * recency(t).score }))
          .sort((a, b) => b.s - a.s)
          .map((x) => x.t),
      },
      {
        key: "audience", title: "Top rated by audiences", source: "IMDb's highest rated, favoring recent titles",
        items: tilted(feed.rows.audience, "audience", tilt.audience_recency),
      },
      {
        key: "critics", title: "Critics' favorites", source: "Best reviewed by critics, favoring recent titles",
        items: tilted(feed.rows.critics, "critic", tilt.critics_recency),
        // this row shows the score it's ranked by: Rotten Tomatoes, or Metacritic if there's no RT
        line: (t) => [latestYear(t), t.rt != null ? `RT ${t.rt}%` : t.mc != null ? `MC ${t.mc}` : null].filter(Boolean).join(" · "),
      },
      {
        key: "new", title: "New on your services", source: "Added in the last 30 days, newest first",
        items: from(feed.rows.new),
      },
    ];
    for (const d of defs) if (["trending", "audience", "critics", "new"].includes(d.key)) d.items = sinkDisliked(rotate(d.items, d.key)); // Top Picks does this itself
    const [g1, g2] = genreRowDefs(); // spread out: one after Trending, one after Critics' favorites
    if (g1) defs.splice(defs.findIndex((d) => d.key === "trending") + 1, 0, g1);
    if (g2) defs.splice(defs.findIndex((d) => d.key === "critics") + 1, 0, g2);
    /* Variety across rows: the first 10 titles of each row are ones not already in the first
       10 of a row above it, so each row leads with something different. Titles shown higher up
       aren't dropped, just moved behind those 10. Your library and the Netflix Top 10 keep
       their own order. */
    const UNIQUE_FIRST = 10, shownAbove = new Set();
    for (const d of defs) {
      if (d.library) continue;
      const front = [], later = [], rest = [];
      for (const t of d.items) {
        if (front.length >= UNIQUE_FIRST) rest.push(t);
        else if (shownAbove.has(t.id)) later.push(t);
        else front.push(t);
      }
      d.items = [...front, ...later, ...rest];
      for (const t of front) shownAbove.add(t.id);
    }
    // Only Netflix publishes official viewing numbers, so its Top 10 shows only when the Netflix filter is selected
    const hasNetflix = myServices.includes("netflix") && filter === "netflix";
    if (hasNetflix && feed.rows.netflix.length) {
      // right after Top Picks: it's the only real viewing data, so it leads the popularity rows
      defs.splice(defs.findIndex((d) => d.key === "picks") + 1, 0, {
        key: "netflix", title: "Netflix Top 10",
        source: "Most watched in the US" + (feed.netflix_week ? `, week ending ${fmtDate(feed.netflix_week)}` : ", updated weekly"),
        items: feed.rows.netflix.map((r) => T[r.id] && { ...T[r.id], _rank: r.rank, _kind: r.kind }).filter((t) => t && rightKind(t)),
        rank: true,
        forceService: "netflix",
      });
    }
    return defs;
  }

  /* Year of the latest release: the release year for movies, the most recent
   * season's year for TV (falling back to the premiere year). */
  const latestYear = (t) => {
    const d = (t.type === "tv" && t.latest_air) || t.release;
    return d ? d.slice(0, 4) : t.year ? String(t.year) : "";
  };
  /* Details screen: TV shows show premiere to latest season ("2024–2026"). */
  const yearRange = (t) => {
    const first = t.year ? String(t.year) : (t.release || "").slice(0, 4);
    const last = latestYear(t);
    return t.type === "tv" && first && last && last !== first ? `${first}–${last}` : last || first;
  };
  /* Line 1 of every card's subtitle: latest year and IMDb rating. */
  const metaLine1 = (t) => [latestYear(t), t.imdb != null && `IMDb ${t.imdb.toFixed(1)}`].filter(Boolean).join(" · ");

  /* "In your list" icon: a simple bookmark ribbon, drawn like the header icons. */
  // small "opens a website" arrow on score tiles that link out (IMDb; Rotten Tomatoes and Metacritic when their exact page is known)
  const OPEN_ARROW = `<svg class="open-arrow" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 16L16 8M9 8h7v7"/></svg>`;
  const BOOKMARK = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="currentColor"><path d="M7 3h10a1 1 0 0 1 1 1v17l-6-4.2L6 21V4a1 1 0 0 1 1-1z"/></svg>`;

  const THUMB = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="currentColor"><path d="M2 10.5h3.5V21H2zM7.5 21h9.2a2 2 0 0 0 1.96-1.6l1.3-6.5A2 2 0 0 0 18 10.5h-4.6l.7-3.6a2 2 0 0 0-.55-1.8L12.6 4l-5.1 5.6z"/></svg>`;
  const CHECK = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
  /* Status circles in a poster's top-right corner, always in this order: liked, in your
     list, watched. Each is left out where every poster in that row would have it. */
  function marksHtml(t, rowKey, plain) {
    const m = (svg, label) => `<span class="mark" title="${label}">${svg}</span>`;
    return [
      thumbs[t.id]?.v > 0 && rowKey !== "myliked" ? m(THUMB, "Liked") : "",
      watchlist[t.id] && !["watchlist", "mylist"].includes(rowKey) ? m(BOOKMARK, "In your list") : "",
      isWatched(t) && !plain ? m(CHECK, "Watched") : "",
    ].join("");
  }

  /* Which of your services a poster's badge shows. Since Disney+ and Hulu merged apps (Dec 2026),
     most Hulu titles are also listed under Disney+; with both picked, they show Hulu, where they
     come from (and where standalone Hulu subscribers watch). With only one picked, it's that one. */
  const BADGE_PREFER = [["hulu", "disney"]]; // [preferred, over]
  function badgeService(services, mine) {
    const have = services.filter((s) => mine.includes(s));
    for (const [pref, over] of BADGE_PREFER) if (have.includes(pref) && have.includes(over)) return pref;
    return have[0];
  }
  function cardHtml(t, def) {
    const away = isAway(t); // left your services: dimmed, with a note in the middle and the badge of the service it was on
    const was = away && savedServices(t.id);
    const svcKey = away ? was.find((s) => myServices.includes(s)) || was[0] : def.forceService || badgeService(t.services, activeServices()) || badgeService(t.services, myServices);
    const showSeen = isWatched(t) && !def.plain; // the Watched tab doesn't badge every poster
    const svc = svcKey && svcInfo(svcKey);
    return `
      <button class="card ${showSeen ? "is-watched" : ""} ${away ? "is-away" : ""}" data-id="${esc(t.id)}" aria-label="${esc(t.title)}">
        <div class="poster">
          ${t.poster ? `<img loading="${def.eager ? "eager" : "lazy"}" src="${IMG}w342${esc(t.poster)}" alt="" onload="this.classList.add('in')">` : `<div class="no-img">${esc(t.title)}</div>`}
          ${def.rank ? `<span class="rank">#${t._rank}</span>` : def.key === "picks" && newSeasonIds.has(t.id) ? `<span class="new-season">New season</span>` : ""}
          <span class="marks">${marksHtml(t, def.key, def.plain)}</span>
          ${away ? `<span class="away-note">No longer available</span>` : ""}
          ${svc ? `<span class="badge" style="background:${esc(svc.color)}">${esc(svc.name)}</span>` : ""}
        </div>
        <div class="name">${esc(t.title)}</div>
        <div class="meta">${esc(def.line ? def.line(t) : metaLine1(t)) || "&nbsp;"}</div>
      </button>`;
  }

  /* keepPlace: after a rating, genre change or data refresh, every row keeps
   * its scroll position except Top Picks, which re-ranks and starts over at
   * its first title. Without keepPlace (filter changes), all rows start over. */
  /* Changing a filter redraws the rows but keeps your place on the page: the row at the top of
     the screen stays there (each row starts again at its first title, since its titles changed).
     If that row isn't shown for the new filter, the page stays at the same height instead. */
  function renderInPlace() {
    const headerBottom = $(".top").getBoundingClientRect().bottom;
    const anchor = [...document.querySelectorAll("#rows .row[data-row]")].find((r) => r.getBoundingClientRect().bottom > headerBottom);
    const key = anchor?.dataset.row, before = anchor?.getBoundingClientRect().top, y = window.scrollY;
    render();
    const again = key && document.querySelector(`#rows .row[data-row="${CSS.escape(key)}"]`);
    if (again) window.scrollBy(0, again.getBoundingClientRect().top - before);
    else window.scrollTo({ top: y });
  }

  function renderRows(keepPlace = false) {
    const saved = {};
    const pageY = window.scrollY;
    if (keepPlace) {
      for (const sc of document.querySelectorAll("#rows .row .scroller")) {
        const key = sc.closest(".row").dataset.row;
        if (key && key !== "picks") saved[key] = sc.scrollLeft;
      }
    }
    drawRows();
    if (keepPlace) {
      for (const sc of document.querySelectorAll("#rows .row .scroller")) {
        const key = sc.closest(".row").dataset.row;
        if (key in saved) sc.scrollLeft = saved[key];
      }
      window.scrollTo({ top: pageY });
    }
    showGenreTip();
  }

  /* One-time genre tip on the home screen: a yellow bubble just below the Top Picks row,
     pointing up at its first title. Fades in half a second after the rows first show.
     Goes away for good on "Pick genres" (which opens Settings at Genres),
     "Not now", or liking/disliking any genre. Rating titles doesn't affect it. */
  const GENRE_TIP_KEY = "wtw.tipGenres";
  let genreTipShown = false; // fade in only the first time this visit; later redraws just place it
  function showGenreTip() {
    if (!myServices.length || Object.keys(genrePrefs).length || load(GENRE_TIP_KEY, false)) return;
    const row = $('#rows [data-row="picks"] .scroller');
    if (!row) return;
    let tip = $("#genre-tip");
    if (!tip) {
      $("#rows").insertAdjacentHTML("beforeend", `
        <div id="genre-tip" class="genre-tip ${genreTipShown ? "no-anim" : ""}" role="status">
          <p class="tip-title">Make Top Picks yours</p><p>Tell us the genres you love and we'll tailor your picks to match</p>
          <div class="tip-actions"><button data-genre-tip="pick">Pick genres</button><button data-genre-tip="later">Not now</button></div>
        </div>`);
      tip = $("#genre-tip");
      genreTipShown = true;
    }
    placeGenreTip();
  }
  function placeGenreTip() {
    const tip = $("#genre-tip"), row = $('#rows [data-row="picks"] .scroller');
    if (!tip || !row) return;
    // just below the lowest title text among the posters on screen (not the row's extra padding)
    const box = $("#rows").getBoundingClientRect();
    const onScreen = [...row.querySelectorAll(".card")].filter((c) => c.getBoundingClientRect().left < window.innerWidth);
    const bottom = Math.max(...onScreen.map((c) => c.getBoundingClientRect().bottom));
    tip.style.top = `${bottom - box.top + 14}px`;
    const first = row.querySelector(".card");
    if (first) { const c = first.getBoundingClientRect(); tip.style.setProperty("--caret-x", `${c.left + c.width / 2 - box.left - 16}px`); }
  }
  function dismissGenreTip() {
    save(GENRE_TIP_KEY, true);
    const tip = $("#genre-tip");
    if (!tip) return;
    tip.classList.add("leaving"); // fades in place
    setTimeout(() => tip.remove(), 250);
  }

  /* Behind the welcome card: a tilted, darkened wall of today's trending posters
     (across all services) that fades out toward the card */
  function welcomeWall() {
    let posters = (feed.rows.trending || []).map((id) => feed.titles[id]).filter((t) => t && t.poster).slice(0, 40);
    if (!posters.length) return "";
    while (posters.length < 40) posters = posters.concat(posters).slice(0, 40); // enough to fill the whole screen
    return `<div class="welcome-wall" aria-hidden="true"><div class="wall-grid">${posters.map((t) => `<img src="${IMG}w185${esc(t.poster)}" alt="">`).join("")}</div></div>`;
  }

  function drawRows() {
    // The welcome card sits in the middle of the screen below the header
    $("#rows").classList.toggle("is-welcome", !myServices.length);
    $(".top").hidden = !myServices.length; // no header on the welcome screen; it appears once services are picked
    $("#rows").style.minHeight = myServices.length ? "" : `calc(100dvh - ${$(".top").offsetHeight}px)`;
    if (!myServices.length) {
      $("#rows").innerHTML = `
        ${welcomeWall()}
        <div class="notice welcome">
          <svg class="welcome-logo" viewBox="70 64 372 362" aria-hidden="true"><defs><linearGradient id="welcome-glow" gradientUnits="userSpaceOnUse" x1="0" y1="90" x2="0" y2="400"><stop offset="0" stop-color="#ffd27a"/><stop offset="1" stop-color="#f2801f"/></linearGradient></defs><g transform="translate(0 -18)" fill="none" stroke="url(#welcome-glow)" stroke-width="36" stroke-linecap="round" stroke-linejoin="round"><path d="M196 108 L256 164 L316 108"/><rect x="96" y="182" width="320" height="226" rx="44"/></g><path d="M230 232 L308 277 L230 322 Z" fill="url(#welcome-glow)" stroke="url(#welcome-glow)" stroke-width="8" stroke-linejoin="round"/></svg>
          <b>Welcome to Tivvy</b>
          <p>Discover what to watch. The best shows and movies, picked just for you.</p>
          <button class="done-btn" data-open-settings="welcome">Get started</button>
        </div>`;
      return;
    }
    $("#rows").innerHTML = rowDefs().map(rowHtml).join("");
    preloadLibrary();
    watchSeen();
  }
  function rowHtml(def) {
    const n = feed.row_length || 20;
    return `
      <section class="row" data-row="${def.key}" aria-labelledby="row-${def.key}">
        <div class="row-head">
          <div class="row-title-line"><h2 id="row-${def.key}">${esc(noOrphan(def.title))}</h2>${def.key === "picks" ? `<button class="see-all" data-how-picks>How it works ›</button>`
            : def.library && !libAllEmpty() ? `<button class="see-all" data-open-mylist="${libTab}">See all ›</button>` /* opens Your library at the selected pill, no scrolling needed */ : ""}</div>
          ${def.library ? listPills() : `<p class="source">${esc(noOrphan(def.source))}</p>`}
        </div>
        ${def.library ? libraryBody(def) : def.items.length
          ? `<div class="scroller">${def.items.slice(0, n).map((t) => cardHtml(t, def)).join("")}${def.items.length > n ? `<button class="see-all-tile" data-open-row="${def.key}"><span class="ghost-poster">See all ›</span></button>` : ""}</div>`
          : `<p class="empty">No ${kindWord() === "titles" ? "titles" : kindWord()} here for ${filter === "all" ? "your services" : esc(svcInfo(filter).name)} right now.</p>`}
      </section>`;
  }

  /* "Your library" row. Once anything is saved, liked or watched, three pills switch what the row shows (Watchlist first each time
     the app opens). Up to 20 posters (like every home row), then a "See all" tile that opens the Your
     library page at that tab. An empty pill shows outlined placeholder tiles, the first
     saying what to tap, so the row keeps its height. */
  const libMax = () => feed.row_length || 20; // same as the other home rows
  const LIB_HINT = { list: "Tap <b>＋ Add to list</b> on any title to save it here", liked: "Tap <b>Like</b> on any title to see it here", watched: "Tap <b>Mark watched</b> on any title to see it here" };
  function libTitles(tab) { // titles for a pill, on your services, most recent first
    if (tab === "list") return Object.entries(watchlist).sort((a, b) => (b[1].at || "").localeCompare(a[1].at || ""))
      .map(([id]) => titleOf(id)).filter((t) => t && libShows(t)); // watched titles stay here
    const stamp = tab === "liked" ? thumbs : watched;
    return mlTitles(tab).filter(libShows)
      .sort((a, b) => (stamp[b.id].at || "").localeCompare(stamp[a.id].at || ""));
  }
  // Your library always shows everything you saved on your services (and titles that left
  // them), whatever the home service and TV & movies filters say: the filters are for browsing
  // recommendations. The Your library page has its own filters for narrowing it down.
  const libShows = (t) => !offServices(t) || isAway(t);
  // Nothing saved, liked or watched yet: the row is just the pills, each opening its
  // (empty) tab on the Your library page, which says how to fill it.
  const libAllEmpty = () => !Object.keys(watchlist).length && !mlTitles("liked").length && !mlTitles("watched").length;
  /* Fetch and decode the posters behind the other two pills in the background, and keep
     them in memory, so switching pills shows them at once instead of filling in a
     moment later. The row's own posters load right away (not lazily) for the same reason. */
  const preloaded = new Map();
  function preloadLibrary() {
    setTimeout(() => {
      for (const tab of ["list", "liked", "watched"]) {
        if (tab === libTab) continue;
        for (const t of libTitles(tab).slice(0, libMax())) {
          const src = t.poster && `${IMG}w342${t.poster}`;
          if (src && !preloaded.has(src)) {
            const im = new Image();
            im.src = src;
            im.decode?.().catch(() => {});
            preloaded.set(src, im);
          }
        }
      }
    }, 300);
  }
  function listPills() {
    const pill = libAllEmpty()
      ? (tab, icon, label) => `<button class="list-pill" data-open-mylist="${tab}">${icon}${label}</button>`
      : (tab, icon, label) => `<button class="list-pill" data-lib-tab="${tab}" aria-pressed="${libTab === tab}">${icon}${label}</button>`;
    return `<div class="list-pills">${pill("list", BOOKMARK, "Watchlist")}${pill("liked", THUMB, "Liked")}${pill("watched", CHECK, "Watched")}</div>`;
  }
  function libraryBody(def) {
    if (libAllEmpty()) return "";
    if (!def.items.length) {
      const ghost = (inner = "") => `<div class="ghost-tile"><div class="ghost-poster">${inner}</div></div>`;
      const hint = libTab === "list" && Object.keys(watchlist).length ? "Nothing here on your services" : LIB_HINT[libTab];
      return `<div class="scroller lib-scroller">${ghost(`<span>${hint}</span>`)}${ghost()}${ghost()}${ghost()}</div>`;
    }
    const key = { list: "watchlist", liked: "myliked", watched: "mywatched" }[libTab];
    const cardDef = { key, plain: libTab === "watched", eager: true };
    return `<div class="scroller lib-scroller" data-row="${key}">${def.items.slice(0, libMax()).map((t) => cardHtml(t, cardDef)).join("")}
      <button class="see-all-tile" data-open-mylist="${libTab}"><span class="ghost-poster">See all ›</span></button></div>`;
  }

  function renderFilters() {
    $("#filter-bar").hidden = !myServices.length;
    $("#kind-select").value = kind;
    $("#kind-select").classList.toggle("active", kind !== "all");
    if (!myServices.length) { $("#filters").innerHTML = ""; return; }
    const chips = [{ key: "all", name: "All" }, ...myServices.map(svcInfo).filter(Boolean)];
    $("#filters").innerHTML = chips.map((s) => `
      <button class="chip" data-filter="${esc(s.key)}" aria-pressed="${filter === s.key}">
        ${s.color ? `<span class="dot" style="background:${esc(s.color)}"></span>` : ""}${esc(s.name)}
      </button>`).join("");
  }

  /* "When data updates" at the bottom of Profile. Under each kind of data from the
     internet: when it last updated and when the next update is due. The refresh job is
     scheduled at :17 past every even hour (UTC), and a full refresh runs on the first of
     those at or after 10:00 UTC each morning (5:17 AM Eastern in winter). GitHub often
     starts it late, so the next time is when it's due, not a promise. */
  const FULL_UTC_HOUR = 10; // config.json refresh.full_refresh_utc_hour
  function nextMorning(after) { // the first FULL_UTC_HOUR:00 UTC after this time
    const t = new Date(after);
    t.setUTCHours(FULL_UTC_HOUR, 0, 0, 0);
    if (t <= after) t.setUTCDate(t.getUTCDate() + 1);
    return t;
  }
  function nextSlot(after) { // the first scheduled run at or after this time
    const t = new Date(after);
    t.setUTCMinutes(17, 0, 0);
    while (t < after) t.setUTCHours(t.getUTCHours() + 1);
    while (t.getUTCHours() % 2) t.setUTCHours(t.getUTCHours() + 1);
    return t;
  }
  function dueText(when) {
    const now = new Date();
    if (when - now < 5 * 60000) return "Next update due any minute";
    const time = when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const day = when.toDateString() === now.toDateString() ? "today"
      : when.toDateString() === new Date(now.getTime() + 86400000).toDateString() ? "tomorrow"
      : when.toLocaleDateString(undefined, { weekday: "long" });
    return `Next update due ${day} around ${time}`;
  }
  function renderUpdated() {
    const line = (iso, next) => `Updated ${timeAgo(iso)}\n${dueText(next)}`; // two short lines
    const trend = feed?.trending_updated_at, full = feed?.full_refreshed_at;
    $("#upd-trending").textContent = trend ? line(trend, nextSlot(new Date(new Date(trend).getTime() + 60000))) : "";
    $("#upd-full").textContent = full ? line(full, nextSlot(nextMorning(new Date(full)))) : "";
    $("#upd-netflix").textContent = feed?.netflix_week ? `Latest: the week ending ${fmtDate(feed.netflix_week)}` : "";
  }

  /* Home-row posters arrive a row at a time: in each row, the posters you can see (the first 4)
     wait on their grey cards until all of them have downloaded (at most about a second), then
     fade in together. Posters further along download as you swipe near them (as before, to keep
     data use low) and fade in as they arrive. Posters already on the phone show at once, with
     no fade, so redrawing a row never flickers. */
  const ROW_GROUP = 4, ROW_WAIT_MS = 1000;
  const loaded = (img) => img.complete && img.naturalWidth > 0;
  const whenLoaded = (img) => new Promise((done) => {
    if (img.complete) return done();
    img.addEventListener("load", done, { once: true });
    img.addEventListener("error", done, { once: true });
  });
  function revealRowPosters(scroller) {
    const imgs = [...scroller.querySelectorAll(":scope > .card .poster img:not(.shown):not(.waiting)")];
    if (!imgs.length) return;
    const cards = [...scroller.querySelectorAll(":scope > .card")];
    const first = imgs.filter((img) => cards.indexOf(img.closest(".card")) < ROW_GROUP);
    const rest = imgs.filter((img) => !first.includes(img));
    const show = (list, fade) => list.forEach((img) => { img.classList.remove("waiting"); if (!fade) img.classList.add("instant"); img.classList.add("shown"); });
    const restNow = () => rest.forEach((img) => { // still downloaded only when you swipe near them
      if (loaded(img)) show([img], false); else { img.classList.add("waiting"); whenLoaded(img).then(() => show([img], true)); }
    });
    if (first.every(loaded)) { show(first, false); restNow(); return; }
    first.forEach((img) => { img.loading = "eager"; img.classList.add("waiting"); });
    Promise.race([Promise.all(first.map(whenLoaded)), new Promise((done) => setTimeout(done, ROW_WAIT_MS))])
      .then(() => { show(first, true); restNow(); });
  }
  function watchRowPosters() {
    const rows = $("#rows");
    if (!rows || rows.dataset.postersWatched) return;
    rows.dataset.postersWatched = "1";
    const pending = new Set();
    new MutationObserver((changes) => {
      for (const c of changes) for (const n of c.addedNodes) {
        if (n.nodeType !== 1) continue;
        const scrollers = n.matches?.(".scroller") ? [n] : [...(n.querySelectorAll?.(".scroller") || [])];
        const own = n.closest?.(".scroller");
        for (const s of own ? [own] : scrollers) pending.add(s);
      }
      for (const s of pending) revealRowPosters(s);
      pending.clear();
    }).observe(rows, { childList: true, subtree: true });
    for (const s of rows.querySelectorAll(".scroller")) revealRowPosters(s);
  }

  function render(keepPlace = false) {
    watchRowPosters();
    homeStale = false;
    if (!myServices.includes(filter)) filter = "all";
    renderFilters();
    renderRows(keepPlace);
    renderUpdated();
  }

  // ---------------------------------------------------------------- details
  // "Movie · 2h 15m", or "2 seasons" for a show (says it's a show, and how much there is to watch)
  function lengthBits(t) {
    if (t.type === "tv") return [t.season_count ? `${t.season_count} season${t.season_count === 1 ? "" : "s"}` : "TV series"];
    const m = t.runtime;
    return ["Movie", m ? (m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m}m`) : ""];
  }
  function openDetails(id) {
    const t = titleOf(id);
    // (opening a title doesn't keep it in place: people often open one just to check it out)
    if (!t) return;
    const thumb = thumbs[id]?.v || 0;
    const scores = [
      t.imdb != null && { v: t.imdb.toFixed(1), l: `IMDb · ${fmtCount(t.imdb_votes || 0)} votes`, href: t.imdb_id && `https://www.imdb.com/title/${encodeURIComponent(t.imdb_id)}/` },
      t.rt != null && { v: `${t.rt}%`, l: "Rotten Tomatoes (critics)", href: t.rt_id && `https://www.rottentomatoes.com/${t.rt_id}` },
      t.mc != null && { v: t.mc, l: "Metacritic", href: t.mc_id && `https://www.metacritic.com/${t.mc_id}/` },
      t.watchers > 0 && { v: fmtCount(t.watchers), l: "Watching now on Trakt" },
      t.tmdb_trend_rank && { v: `#${t.tmdb_trend_rank}`, l: `Trending on TMDB today (${t.type === "tv" ? "TV" : "movies"})` },
      t.netflix_rank && { v: `#${t.netflix_rank}`, l: "Netflix Top 10" },
      t.new_date && { v: fmtDate(t.new_date), l: "New on streaming" },
    ].filter(Boolean);
    const services = t.services.map(svcInfo).filter(Boolean);
    $("#details-body").innerHTML = `
      <div class="sheet-head d-head">
        <span class="d-head-title">${esc(t.title)}</span>
        <button class="icon-btn close" data-close aria-label="Close"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="d-top">
        <div class="poster">${t.poster ? `<img src="${IMG}w342${esc(t.poster)}" alt="">` : `<div class="no-img">${esc(t.title)}</div>`}</div>
        <div class="d-info">
          <h2 id="d-title">${esc(noOrphan(t.title))}</h2>
          <div class="d-sub">${[yearRange(t), ...lengthBits(t), t.genres.slice(0, 3).join(", ")].filter(Boolean).map(esc).join(" · ")}</div>
          ${services.length ? `<div class="d-services">${services.map((s) => `<span class="svc ${myServices.includes(s.key) ? "" : "not-mine"}" style="background:${esc(s.color)}">${esc(s.name)}</span>`).join("")}</div>` : ""}
          ${isAway(t) ? `<p class="d-away">No longer available</p>` : ""}
        </div>
      </div>
      ${t.trailer ? `<a class="trailer-row" href="https://www.youtube.com/watch?v=${encodeURIComponent(t.trailer)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" fill="currentColor"><path d="M7 4.5v15l12.5-7.5z"/></svg>Watch trailer</a>` : ""}
      ${scores.length ? `<div class="scores">${scores.map((s) => s.href
        ? `<a class="score linked" href="${esc(s.href)}" target="_blank" rel="noopener"><div class="v">${esc(s.v)}</div><div class="l">${esc(s.l)}</div>${OPEN_ARROW}</a>`
        : `<div class="score"><div class="v">${esc(s.v)}</div><div class="l">${esc(s.l)}</div></div>`).join("")}</div>` : ""}
      ${t.overview ? `<p class="overview">${esc(t.overview)}</p>` : ""}
      <div class="list-btns">
        <button class="list-btn" data-watchlist aria-pressed="${!!watchlist[id]}">${watchlist[id] ? `<span class="btn-icon">${BOOKMARK}</span>Added to list` : "＋ Add to list"}</button>
        <button class="list-btn" data-watched aria-pressed="${isWatched(t)}">${isWatched(t) ? "✓ Watched" : "Mark watched"}</button>
      </div>
      <div class="thumbs">
        <button class="thumb up" data-thumb="1" aria-pressed="${thumb > 0}">👍 Like</button>
        <button class="thumb down" data-thumb="-1" aria-pressed="${thumb < 0}">👎 Not for me</button>
      </div>
      ${t.gone ? "" : castSection(t)}
      ${t.gone ? "" : whyThisPick(t)}`;
    const newTitle = $("#details").dataset.id !== id;
    $("#details").dataset.id = id;
    const firstOpen = !$("#details").open;
    if (firstOpen || newTitle) opened = { id, thumb: thumbs[id] ? { ...thumbs[id] } : null, watched: watched[id] ? { ...watched[id] } : null, listed: watchlist[id] ? { ...watchlist[id] } : null, wasWatched: isWatched(t) };
    showSheet($("#details"));
    if (firstOpen || newTitle) $("#details").scrollTop = 0; // a title always opens at the top (redraws after a tap keep their place)
    if (firstOpen) showRateTip();
  }

  /* One-time tip, the first time someone opens a title: a yellow banner slides up
     from the bottom about half a second after the screen opens. "Got it", Like or
     Not for me fade it away for good. Never shown to someone who has rated anything. */
  const TIP_KEY = "wtw.tipRate";
  function showRateTip() {
    if (Object.keys(thumbs).length || load(TIP_KEY, false) || $("#rate-tip") || $("#genre-tip")) return;
    $("#details").insertAdjacentHTML("beforeend", `
      <div id="rate-tip" class="rate-tip" role="status">
        <span>Tap <b>Like</b> or <b>Not for me</b> on any title. Each tap helps tune your Top Picks.</span>
        <button class="got" data-tip-ok>Got it</button>
      </div>`);
    placeRateTip();
  }
  // Sits just above the Like / Not for me row, with its pointer over the middle of Like
  function placeRateTip() {
    const tip = $("#rate-tip"), row = $("#details .thumbs");
    if (!tip || !row) return;
    const d = $("#details"), box = d.getBoundingClientRect(), r = row.getBoundingClientRect();
    tip.style.top = `${r.top - box.top + d.scrollTop - tip.offsetHeight - 14}px`;
    const like = row.querySelector(".thumb.up").getBoundingClientRect();
    tip.style.setProperty("--caret-x", `${like.left + like.width / 2 - (box.left + 16)}px`);
  }
  function dismissRateTip() {
    const tip = $("#rate-tip");
    save(TIP_KEY, true);
    if (!tip) return;
    tip.classList.add("leaving"); // fades in place
    setTimeout(() => tip.remove(), 250);
  }

  // ---------------------------------------------------------------- why this pick
  const list = (xs) => (xs.length < 2 ? xs.join("") : xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1]);

  /* Plain-language phrase for a signal that helped (good) or held a title back. */
  function phrase(k, p, t, taste, good) {
    const s = p.score;
    if (k === "audience") {
      const votes = `${t.imdb.toFixed(1)} from ${fmtCount(t.imdb_votes || 0)} votes`;
      if (good) return `its ${s >= 80 ? "excellent" : s >= 65 ? "strong" : "solid"} IMDb rating (${votes})`;
      if ((t.imdb_votes || 0) < 2000) return `having few IMDb votes so far (${votes})`;
      return `${s < 25 ? "a low" : "a middling"} IMDb rating (${votes})`;
    }
    if (k === "critic") {
      const bits = [t.rt != null && `Rotten Tomatoes ${t.rt}%`, t.mc != null && `Metacritic ${t.mc}`].filter(Boolean).join(", ");
      return good ? `${s >= 80 ? "great" : "good"} reviews from critics (${bits})` : `mixed reviews from critics (${bits})`;
    }
    if (k === "buzz") {
      const bits = [t.watchers > 0 && `${fmtCount(t.watchers)} watching on Trakt`, t.tmdb_trend_rank && `#${t.tmdb_trend_rank} on TMDB`].filter(Boolean).join(", ");
      const both = t.watchers > 0 && t.tmdb_trend_rank;
      return `${both ? "trending on both Trakt and TMDB" : "trending right now"} (${bits})`;
    }
    if (k === "fresh") {
      const r = recency(t).why;
      const monthYear = (iso) => new Date(iso + "T12:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" });
      if (r === "arrival") {
        const svc = svcInfo(badgeService(t.services, activeServices()) || t.services[0]);
        const season = t.type === "tv" && t.latest_air === t.new_date && t.release !== t.new_date;
        return `${season ? "a new season" : "being new"}${svc ? ` on ${svc.name}` : ""} (${fmtDate(t.new_date)})`;
      }
      if (r === "season") return `a recent season (${monthYear(t.latest_air)})`;
      return `${t.type === "tv" ? "premiering" : "coming out"} recently (${monthYear(t.release)})`;
    }
    if (k === "taste") {
      const e = taste.explain(t);
      if (good) {
        if (e.likedSimilar.length) return `being similar to ${list(e.likedSimilar.slice(0, 2))}, which you liked`;
        if (e.likedGenres.length) { const g = e.likedGenres.slice(0, 2); return `being ${list(g)}, ${g.length > 1 ? "genres" : "a genre"} you like`; }
        return "matching your ratings";
      }
      if (e.dislikedSimilar.length) return `being similar to ${list(e.dislikedSimilar.slice(0, 2))}, which you didn't like`;
      if (e.dislikedGenres.length) { const g = e.dislikedGenres.slice(0, 2); return `being ${list(g)}, ${g.length > 1 ? "genres" : "a genre"} you don't like`; }
      return "not matching your ratings";
    }
    return k;
  }

  /* Cast: top-billed actors (up to 8): rounded photo, then name and character left-aligned, scrolling sideways.
     No photo: their initials in a plain circle. */
  /* Cast isn't in feed.json (it would make every download about 30% bigger): it's in 100 small
     files, data/cast/NN.json by TMDB id (m55721 -> 21), fetched when a title's screen opens and
     kept for the rest of the visit. Until it arrives the section is an empty placeholder. */
  const castFiles = {}; // "<data version>|NN" -> { promise, data }
  function castFile(id) {
    const nn = String(parseInt(id.slice(1), 10) % 100).padStart(2, "0");
    const key = `${feed.generated_at}|${nn}`;
    if (!castFiles[key]) {
      const entry = (castFiles[key] = {});
      entry.promise = fetch(`data/cast/${nn}.json?d=${encodeURIComponent(feed.generated_at)}`)
        .then((r) => (r.ok ? r.json() : {}))
        .then((data) => (entry.data = data))
        .catch(() => { delete castFiles[key]; return {}; });
    }
    return castFiles[key];
  }
  /* Photos: the grey tiles stay until the photos you can see (the first 4) have downloaded, at
     most about a second, then the whole cast fades in at once instead of photo by photo. Photos
     further along fade in as they arrive. Loading starts when a finger touches a poster. */
  const castShown = new Set(); // titles whose first photos are ready this visit (shown at once)
  function preloadCastPhotos(cast, maxMs = 1000) {
    const one = (path) => new Promise((done) => {
      const im = new Image();
      im.onload = im.onerror = () => done();
      im.src = `${IMG}w185${path}`;
    });
    const photos = cast.slice(0, 4).map((p) => p[2]).filter(Boolean);
    return Promise.race([Promise.all(photos.map(one)), new Promise((done) => setTimeout(done, maxMs))]);
  }
  function prefetchCast(id) {
    const file = castFile(id);
    file.promise.then((data) => data[id] && preloadCastPhotos(data[id]));
  }
  function castSection(t) {
    if (t.cast) return castHtml(t.cast); // data from before cast moved to its own files
    if (t.cast_list) return castLineHtml(t.cast_list);
    if (feed.cast_flags && !t.has_cast) return ""; // no Cast section for this title: no placeholder either
    const file = castFile(t.id);
    if (file.data && castShown.has(t.id)) return castHtml(file.data[t.id]);
    // Until then the heading and grey tiles hold the space, so nothing moves.
    // No cast after all (older data): the placeholder fades away.
    file.promise.then((data) => {
      const cast = data[t.id];
      const el = () => document.querySelector(`#details [data-cast-for="${CSS.escape(t.id)}"]`);
      if (!cast?.length) {
        const e = el();
        if (e) { e.classList.add("is-gone"); setTimeout(() => e.remove(), 150); }
        return;
      }
      preloadCastPhotos(cast).then(() => {
        castShown.add(t.id);
        const e = el();
        if (e) e.outerHTML = castHtml(cast, true);
      });
    });
    const tile = `<div class="cast-card"><div class="cast-photo"></div><div class="skel-line"></div><div class="skel-line short"></div></div>`;
    return `<section class="cast is-loading" data-cast-for="${esc(t.id)}" aria-hidden="true"><h3>Cast</h3><div class="cast-scroll">${tile.repeat(4)}</div></section>`;
  }
  // Fewer than 3 photos (mostly documentaries about real people): a line of names, roles in brackets
  function castLineHtml(list) {
    const items = list.map(([name, role]) => `<span class="cast-person">${esc(name)}</span>${role ? ` <span class="cast-line-role">(${esc(role)})</span>` : ""}`);
    return `<section class="cast"><h3>Cast</h3><p class="cast-line">${items.join(", ")}</p></section>`;
  }
  function castHtml(cast, fadeIn = false) {
    if (!cast?.length) return "";
    const initials = (n) => n.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
    return `
      <section class="cast${fadeIn ? " fade-in" : ""}">
        <h3>Cast</h3>
        <div class="cast-scroll">${cast.map(([name, role, photo], i) => `
          <div class="cast-card">
            ${photo
              ? `<div class="cast-photo"><img loading="${i < 4 ? "eager" : "lazy"}" src="${IMG}w185${esc(photo)}" alt="" onload="this.classList.add('in')"></div>`
              : `<div class="cast-photo no-photo">${esc(initials(name))}</div>`}
            <div class="cast-name">${esc(name)}</div>
            ${role ? `<div class="cast-role">${esc(role)}</div>` : ""}
          </div>`).join("")}
        </div>
      </section>`;
  }

  function whyThisPick(t) {
    const taste = tasteModel();
    const { parts, total } = breakdown(t, taste);
    const match = Math.round(total);
    const has = parts.filter((p) => p.score !== null);

    let lead;
    if (isWatched(t)) lead = `You've marked this as watched, so it's hidden from your rows. Its match score of ${match} comes`;
    else if (thumbs[t.id]?.v < 0) lead = `You marked this Not for me, so it's hidden from your rows. Its match score of ${match} comes`;
    else if (!onMyServices(t)) lead = `This isn't on ${filter === "all" ? "your services" : "the service you're viewing"}, so it's not in your Top Picks. Its match score of ${match} comes`;
    else if ((t.imdb_votes || 0) < picksMinVotes()) lead = `Top Picks only includes titles with ${fmtCount(picksMinVotes())}+ IMDb votes, and this has ${t.imdb_votes ? fmtCount(t.imdb_votes) : "no IMDb rating yet"}, so it's not in your Top Picks. Its match score of ${match} comes`;
    else if (!rightKind(t)) lead = `This is a ${t.type === "tv" ? "TV show" : "movie"}, and you're viewing ${kindWord()} only, so it's not in your Top Picks right now. Its match score of ${match} comes`;
    else {
      const picks = addGems(topPicks()); // as shown on the home screen, with hidden gems
      const rank = picks.findIndex((x) => x.id === t.id) + 1;
      const shown = feed.row_length || 20;
      lead = rank <= shown ? `#${rank} in your Top Picks` : `#${rank} of ${picks.length} in your Top Picks (below the ${shown} shown)`;
      if (newSeasonIds.has(t.id)) lead = `#${rank} in your Top Picks: a new season of a show you ${thumbs[t.id]?.v > 0 ? "liked" : "watched"} came out ${fmtDate(t.latest_air)}, so it's at the front for 2 weeks. Its match score of ${match} comes`;
      if (gemIds.has(t.id)) lead = `A hidden gem, mixed into your Top Picks at #${rank}: critics and audiences rate it very highly, but it isn't widely watched yet. Its match score of ${match} comes`;
    }

    // Helped: signals scoring 60+, biggest contribution first. Held back: a weak
    // audience, critic or taste score with real weight (trending and new are
    // bonuses, so missing out on them isn't called a drawback).
    let helped = has.filter((p) => p.score >= 60).sort((a, b) => b.pts - a.pts);
    // the top two, plus a third if it adds nearly as much as the second
    helped = helped.slice(0, helped.length > 2 && helped[2].pts >= 0.9 * helped[1].pts ? 3 : 2);
    const held = has.filter((p) => ["audience", "critic", "taste"].includes(p.k) && p.score < 45 && p.weight >= 0.15)
      .sort((a, b) => b.weight * (100 - b.score) - a.weight * (100 - a.score))[0];

    let sentence = lead;
    const ranked = !lead.endsWith(" comes");
    if (helped.length) sentence += `${ranked ? ", mostly because of" : " mostly from"} ${list(helped.map((p) => phrase(p.k, p, t, taste, true)))}`;
    else {
      if (!ranked) sentence = sentence.replace(/ Its match score of (\d+) comes$/, " Its match score is $1");
      sentence += ". None of its scores stand out";
    }
    if (held) sentence += `${helped.length ? ", held back by" : ". It's held back by"} ${phrase(held.k, held, t, taste, false)}`;
    sentence += ".";
    const missing = parts.filter((p) => p.score === null && p.k !== "taste").map((p) => (p.k === "critic" ? "critic score" : "IMDb rating"));
    if (missing.length) sentence += ` It has no ${missing.join(" or ")}, so ${missing.length > 1 ? "those were" : "that was"} skipped.`;

    const label = { audience: "Audience", taste: "Your taste", buzz: "Trending", critic: "Critics", fresh: "New & recent" };
    // Where each signal's numbers come from, shown in small grey under its name
    const source = { audience: "IMDb", taste: "Your likes and genres", buzz: "TMDB and Trakt", critic: "Rotten Tomatoes and Metacritic", fresh: "Release and streaming dates" };
    const name = (k) => `${label[k]}<span class="src">${source[k]}</span>`;
    const rows = parts.map((p) => p.score === null
      ? `<tr class="skip"><td>${name(p.k)}</td><td colspan="3">${p.k === "taste" ? "No thumbs or genre likes yet" : "No score, skipped"}</td></tr>`
      : `<tr><td>${name(p.k)}</td><td>${Math.round(p.score)}</td><td>${Math.round(p.weight * 100)}%</td><td>${p.pts.toFixed(1)}</td></tr>`).join("");
    return `
      <section class="why">
        <h3>Why this pick</h3>
        <p class="why-text">${esc(sentence)}</p>
        <table class="why-table">
          <thead><tr><th>Signal</th><th>Score</th><th>Weight</th><th>Points</th></tr></thead>
          <tbody>${rows}</tbody>
          <tfoot><tr><td>Match score</td><td></td><td></td><td>${match}</td></tr></tfoot>
        </table>
        <p class="hint">Scores are out of 100. Points = score × weight; the points add up to the match score that ranks Top Picks.</p>
      </section>`;
  }

  /* Saved with every save, like and watched mark (and kept up to date while the title is
     in the data), so Your library can still show it if it leaves your services. */
  const keep = (t) => ({ title: t.title, type: t.type, poster: t.poster || null, year: latestYear(t) || null, services: t.gone ? t.was
    : offServices(t) && savedServices(t.id).length ? savedServices(t.id) : t.services }); // keeps the service it left
  const entry = (t) => ({ ...keep(t), at: new Date().toISOString() });
  function refreshSaved() {
    for (const [store, recs] of [[STORE.watchlist, watchlist], [STORE.thumbs, thumbs], [STORE.watched, watched]]) {
      let changed = false;
      for (const [id, r] of Object.entries(recs)) {
        const t = feed.titles[id];
        if (!t) continue;
        const k = keep(t);
        if (offServices(t)) delete k.services; // keep the services it was on while it was on yours
        if (Object.keys(k).some((x) => JSON.stringify(r[x]) !== JSON.stringify(k[x]))) { Object.assign(r, k); changed = true; }
      }
      if (changed) save(store, recs);
    }
  }
  function redrawDetails(id) {
    const d = $("#details"), y = d.scrollTop;
    openDetails(id);
    d.scrollTop = y;
    placeRateTip(); // buttons can shift when the screen is redrawn
  }
  /* Like never moves titles while browsing (Not for me and Mark watched do, when the
     title's screen closes: see leaveOnClose). The poster
     changes in place (dimmed, "✓ Watched", bookmark) and the rows update at the next
     natural moment: reopening the app, changing a filter or closing Settings. */
  let homeStale = false;
  const KEEPS = ["watchlist", "netflix"]; // rows that keep watched and Not for me titles
  function patchCards(id) {
    const t = titleOf(id);
    for (const card of document.querySelectorAll(`#rows .card[data-id="${CSS.escape(id)}"], #ml-grid .card[data-id="${CSS.escape(id)}"], #rp-grid .card[data-id="${CSS.escape(id)}"]`)) {
      const row = card.closest("[data-row]").dataset.row;
      const plain = row === "mywatched"; // the Watched tab doesn't mark every poster watched
      card.querySelector(".marks").innerHTML = marksHtml(t, row, plain);
      const leaving = row === "mywatched" ? !isWatched(t)
        : row === "mylist" ? !watchlist[id]
        : row === "myliked" ? !(thumbs[id]?.v > 0)
        : !KEEPS.includes(row) && thumbs[id]?.v < 0;
      card.classList.toggle("is-watched", isWatched(t) && !plain);
      card.classList.toggle("is-passed", leaving);
    }
  }
  /* Saving, liking or marking watched updates the "Your library" row right away (its
     height only changes when it goes from just-pills to full or back). If that changes
     the height above what you're looking at, the page scrolls by the same amount so
     nothing on screen moves. `changed` names the pill the change was for: when the row
     comes out of its empty state, that pill is selected so the new title shows. */
  /* The "Because you liked…" row only changes during a visit when its title stops being one of
     your favorites (no longer liked or on your watchlist), or when its wording would be wrong
     ("Because you liked" for a title you've unliked but kept on your list, or the other way).
     A new like doesn't make it jump: it joins the line for a new day. Like the Your library row,
     the page shifts so nothing on screen moves. */
  function updateBecauseRow() {
    const rows = $("#rows");
    const old = rows.querySelector('[data-row="because"]');
    const def = myServices.length && rowDefs().find((d) => d.key === "because");
    if ((old?.querySelector("h2")?.textContent || null) === (def?.title ? noOrphan(def.title) : null)) return;
    const anchor = (lastCardRow?.isConnected && !["because", "watchlist"].includes(lastCardRow.dataset.row) && lastCardRow)
      || [...rows.querySelectorAll('.row:not([data-row="because"]):not([data-row="watchlist"])')].find((r) => r.getBoundingClientRect().bottom > 0);
    const before = anchor && anchor.getBoundingClientRect().top;
    if (def) {
      const tmp = document.createElement("div");
      tmp.innerHTML = rowHtml(def).trim();
      if (old) old.replaceWith(tmp.firstElementChild); else rows.querySelector('[data-row="watchlist"]')?.after(tmp.firstElementChild);
    } else if (old) old.remove();
    if (anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - before);
    placeGenreTip();
    watchSeen();
  }
  function updateWatchlistRow(resetX = false, changed = null) {
    const rows = $("#rows");
    const old = rows.querySelector('[data-row="watchlist"]');
    if (changed && old && !old.querySelector("[data-lib-tab]") && !libAllEmpty()) { libTab = changed; resetX = true; }
    // Keep still the row of the title you opened (so closing it never shows a jump);
    // otherwise the first row on screen.
    const anchor = (lastCardRow?.isConnected && lastCardRow.dataset.row !== "watchlist" && lastCardRow)
      || [...rows.querySelectorAll('.row:not([data-row="watchlist"])')].find((r) => r.getBoundingClientRect().bottom > 0);
    const before = anchor && anchor.getBoundingClientRect().top;
    const def = myServices.length && rowDefs().find((d) => d.key === "watchlist");
    // A title just added to the pill on screen goes to the front: start the row there so it
    // shows (otherwise it lands just off the left edge when the row was swiped). Changes to
    // another pill, and removals, keep the row where it was.
    const shownIds = old ? [...old.querySelectorAll(".scroller > .card")].map((c) => c.dataset.id) : [];
    if (changed && def?.items[0] && !shownIds.includes(def.items[0].id)) resetX = true;
    const keepX = !resetX && old && old.querySelector(".scroller")?.scrollLeft;
    if (def) {
      const tmp = document.createElement("div");
      tmp.innerHTML = rowHtml(def).trim();
      const fresh = tmp.firstElementChild;
      if (old) old.replaceWith(fresh); else rows.querySelector('[data-row="picks"]')?.after(fresh);
      const sc = fresh.querySelector(".scroller");
      if (sc && keepX) sc.scrollLeft = keepX;
    } else if (old) old.remove();
    if (anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - before);
    placeGenreTip(); // the watchlist row above it may have appeared or gone
    preloadLibrary();
  }
  function toggleWatchlist(id) {
    if (watchlist[id]) delete watchlist[id];
    else watchlist[id] = entry(titleOf(id));
    save(STORE.watchlist, watchlist);
    redrawDetails(id);
    patchCards(id);
    libChanged("list");
    updateBecauseRow();
    if ($("#search").open) renderSearch();
  }
  function toggleWatched(id) {
    if (isWatched(titleOf(id))) delete watched[id];
    else watched[id] = entry(titleOf(id));
    save(STORE.watched, watched);
    redrawDetails(id);
    patchCards(id);
    libChanged("watched");
    updateBecauseRow();
    homeStale = true;
    if ($("#search").open) renderSearch();
  }

  /* Leaving what you're looking at: when a title's screen closes, every poster of it that no
     longer belongs where it is fades out, the gap closes (or the grid glides together), and a
     banner says what you did, with Undo for 5 seconds. Undo puts the title back exactly as it
     was when its screen opened (rating, watched and watchlist).
     - Home rows and "See all" pages: titles marked watched or Not for me leave.
     - Your library (row and page): a title leaves the pill or tab it no longer belongs to
       (removed from the list, marked watched from Watchlist, unliked or Not for me from
       Liked, un-marked from Watched).
     Feedback rule: a banner when the title disappears or nothing on screen shows the change;
     Not for me always gets one, since it's never marked on posters. */
  let opened = null, undoTimer = null, undoState = null, undoShowTimer = null, undoRun = 0;
  let libPending = null; // the Your library row waits for the title's screen to close
  const LIBRARY_ROWS = ["mylist", "myliked", "mywatched"];
  function libChanged(pill) { // a save, like or watched mark: update the Your library row now, or on close
    if ($("#details").open) libPending = libPending || pill;
    else updateWatchlistRow(false, pill);
  }
  function flushLibrary() {
    if (libPending === null) return;
    const pill = libPending; libPending = null;
    updateWatchlistRow(false, pill);
  }
  function leaveOnClose() {
    const o = opened, id = o?.id, t = id && titleOf(id);
    const page = $("#mylist").open ? redrawLibraryGrid() : { left: false, done: Promise.resolve() };
    if (!t || document.visibilityState !== "visible") { flushLibrary(); return; }
    const ch = {
      disliked: thumbs[id]?.v < 0 && !(o.thumb?.v < 0),
      watched: isWatched(t) && !o.wasWatched,
      unlisted: !!o.listed && !watchlist[id],
      unliked: o.thumb?.v > 0 && !(thumbs[id]?.v > 0) && !(thumbs[id]?.v < 0),
      unwatched: o.wasWatched && !isWatched(t),
    };
    const what = ch.disliked ? "Marked not for me" : ch.watched ? "Marked as watched" : ch.unlisted ? "Removed from your list"
      : ch.unliked ? "Like removed" : ch.unwatched ? "Marked as not watched" : null;
    const q = CSS.escape(id), live = (sel) => [...document.querySelectorAll(sel)].filter((c) => !c.classList.contains("removed"));
    const cards = ch.disliked || ch.watched
      ? live(`#rows .card[data-id="${q}"], #rp-grid .card[data-id="${q}"]`)
        .filter((c) => { const row = c.closest("[data-row]")?.dataset.row; return row && !KEEPS.includes(row) && !LIBRARY_ROWS.includes(row); })
      : [];
    if (!libTitles(libTab).some((x) => x.id === id)) cards.push(...live(`#rows [data-row="watchlist"] .scroller > .card[data-id="${q}"]`));
    if (!what || (!cards.length && !page.left && !ch.disliked)) { page.done.then(flushLibrary); return; }
    const disliked = ch.disliked;
    // One step at a time, each waiting for the last to actually finish (fixed timers drifted
    // on the phone, where closing the screen can delay the first frames): the poster fades,
    // then the row closes the gap, then the banner slides up. Each wait has a fallback.
    const after = (el, prop, fallback) => new Promise((done) => {
      const t = setTimeout(done, fallback);
      el.addEventListener("transitionend", function end(e) {
        if (e.target !== el || e.propertyName !== prop) return;
        el.removeEventListener("transitionend", end); clearTimeout(t); done();
      });
    });
    const steps = cards.map(async (c) => {
      requestAnimationFrame(() => c.classList.add("removing")); // after the screen has closed
      await after(c, "opacity", 600);
      if (!c.classList.contains("removing")) return; // undone already
      if (c.parentElement.classList.contains("scroller")) {
        c.style.width = `${c.offsetWidth}px`;
        c.offsetWidth; // start the collapse from the current width
        c.classList.add("collapsing");
        c.style.width = "";
        await after(c, "width", 700);
        if (c.classList.contains("removing")) c.classList.add("removed");
      } else if (c.classList.contains("removing")) {
        await glideGrid(c.parentElement, () => c.classList.add("removed")); // the posters after it glide up
      }
    });
    const run = ++undoRun;
    clearTimeout(undoShowTimer);
    Promise.all([...steps, page.done]).then(() => {
      flushLibrary(); // the Your library row catches up once its poster has gone
      if (run !== undoRun) return; // a newer removal took over
      undoShowTimer = setTimeout(() => { // right after everything settles
        $("#undo-text").textContent = what;
        showUndo({ ...o, cards });
      }, 0);
    });
  }
  /* Grids (Your library, "See all"): when posters leave, the ones after them glide into their
     new places (0.2 s, like a row closing its gap) instead of jumping. `change` updates the
     grid; posters that stay start where they were and move to where they are now. */
  function glideGrid(grid, change) {
    const before = new Map([...grid.querySelectorAll(".card:not(.removed)")].map((c) => [c.dataset.id, c.getBoundingClientRect()]));
    change();
    const moving = [];
    for (const c of grid.querySelectorAll(".card:not(.removed)")) {
      const was = before.get(c.dataset.id);
      if (!was) continue;
      const now = c.getBoundingClientRect();
      const dx = was.left - now.left, dy = was.top - now.top;
      if (!dx && !dy) continue;
      c.style.transition = "none";
      c.style.transform = `translate(${dx}px, ${dy}px)`;
      moving.push(c);
    }
    if (!moving.length) return Promise.resolve();
    grid.offsetWidth; // start from the old places
    for (const c of moving) { c.style.transition = "transform .2s ease"; c.style.transform = ""; }
    return new Promise((done) => setTimeout(() => { for (const c of moving) c.style.transition = ""; done(); }, 220));
  }
  /* Your library page: closing a title redraws the grid. Posters that leave (e.g. marked
     watched from Watchlist) fade out first (0.15 s), then the rest glide into place. */
  function redrawLibraryGrid() {
    const page = $("#mylist"), grid = $("#ml-grid"), y = page.scrollTop;
    const old = [...grid.querySelectorAll(".card")];
    const spots = new Map(old.map((c) => [c.dataset.id, c.getBoundingClientRect()]));
    renderMyList(true);
    page.scrollTop = y;
    const stays = new Set([...grid.querySelectorAll(".card")].map((c) => c.dataset.id));
    const leaving = old.filter((c) => !stays.has(c.dataset.id));
    if (!leaving.length) return { left: false, done: Promise.resolve() };
    // the leaving posters fade out where they were, with the others held in their old places
    const now = grid.getBoundingClientRect();
    const ghosts = leaving.map((c) => {
      const r = spots.get(c.dataset.id);
      Object.assign(c.style, { position: "absolute", left: `${r.left - now.left}px`, top: `${r.top - now.top}px`, width: `${r.width}px`, margin: "0", pointerEvents: "none" });
      grid.append(c);
      return c;
    });
    const held = [];
    for (const c of grid.querySelectorAll(".card")) {
      if (ghosts.includes(c)) continue;
      const was = spots.get(c.dataset.id), r = c.getBoundingClientRect();
      if (!was) continue;
      const dx = was.left - r.left, dy = was.top - r.top;
      if (dx || dy) { c.style.transform = `translate(${dx}px, ${dy}px)`; held.push(c); }
    }
    requestAnimationFrame(() => { for (const g of ghosts) { g.style.transition = "opacity .15s ease"; g.style.opacity = "0"; } });
    const done = new Promise((finish) => setTimeout(() => {
      for (const g of ghosts) g.remove();
      for (const c of held) { c.style.transition = "transform .2s ease"; c.style.transform = ""; }
      setTimeout(() => { for (const c of held) c.style.transition = ""; finish(); }, 220);
    }, 160));
    return { left: true, done };
  }

  function showUndo(state) {
    undoState = state;
    placeBanners(); // over whatever page is open
    const b = $("#undo-banner");
    b.classList.remove("in", "out"); // a banner still fading out starts over
    b.hidden = false;
    raise(b);
    b.offsetWidth; // start from the hidden state, so it fades in
    b.classList.add("in");
    clearTimeout(undoTimer);
    undoTimer = setTimeout(hideUndo, 5000);
  }
  function hideUndo() {
    const b = $("#undo-banner");
    b.classList.add("out"); // fades out quickly where it is
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => { b.hidden = true; lower(b); b.classList.remove("in", "out"); }, 160);
    undoState = null;
  }
  function undoRemoval() {
    const s = undoState;
    if (!s) return;
    hideUndo();
    if (s.thumb) thumbs[s.id] = s.thumb; else delete thumbs[s.id];
    if (s.watched) watched[s.id] = s.watched; else delete watched[s.id];
    if (s.listed) watchlist[s.id] = s.listed; else delete watchlist[s.id];
    save(STORE.thumbs, thumbs);
    save(STORE.watched, watched);
    save(STORE.watchlist, watchlist);
    for (const c of s.cards) {
      if (!c.isConnected) continue; // its row was redrawn (Your library): updateWatchlistRow brings it back
      const back = () => { c.classList.remove("removed", "collapsing"); c.style.width = ""; };
      if (c.parentElement.classList.contains("scroller")) back();
      else glideGrid(c.parentElement, back); // in a grid, the others glide aside to make room
      requestAnimationFrame(() => c.classList.remove("removing")); // fades back in
    }
    patchCards(s.id);
    updateWatchlistRow();
    if ($("#mylist").open) redrawLibraryGrid(); // back on the Your library page too
    updateBecauseRow();
    homeStale = true;
  }

  function setThumb(id, v) {
    const t = titleOf(id);
    if (thumbs[id]?.v === v) delete thumbs[id];
    else thumbs[id] = { v, ...keep(t), genres: t.genres, recs: t.recs, at: new Date().toISOString() };
    save(STORE.thumbs, thumbs);
    const d = $("#details"), y = d.scrollTop;
    openDetails(id); // redraw so "Why this pick" reflects the new rating
    d.scrollTop = y;
    patchCards(id);
    libChanged("liked");
    updateBecauseRow();
    homeStale = true;
    dismissRateTip(); // rating is what the tip asks for
  }

  // ---------------------------------------------------------------- your list page
  /* "See all" on Your watchlist. Two tabs: titles in your list you haven't watched,
     and everything you've marked watched. Like the home screen, nothing moves while
     you're on it: it updates when you switch tabs, sort or filter, or reopen it. */
  const ML_SORTS = {
    list: [["added", "Recently added"], ["match", "Best match for you"], ["imdb", "IMDb rating"], ["newest", "Newest release"], ["az", "A–Z"]],
    liked: [["added", "Recently liked"], ["match", "Best match for you"], ["imdb", "IMDb rating"], ["newest", "Newest release"], ["az", "A–Z"]],
    watched: [["added", "Recently watched"], ["imdb", "IMDb rating"], ["az", "A–Z"]],
  };
  const ml = { tab: "list", sort: { list: "added", liked: "added", watched: "added" }, kind: "all", service: "all" };
  const ML_ROW = { list: "mylist", liked: "myliked", watched: "mywatched" };
  const latestDate = (t) => (t.type === "tv" ? t.latest_air : t.release) || "";
  function mlTitles(tab) {
    if (tab === "list") return Object.keys(watchlist).map(titleOf).filter((t) => t && !isWatched(t));
    if (tab === "liked") return Object.keys(thumbs).filter((id) => thumbs[id].v > 0).map(titleOf).filter(Boolean);
    return Object.keys(watched).map(titleOf).filter((t) => t && isWatched(t));
  }
  /* Showing a new grid (opening a page, or changing its tab, sort or filter): the old
     grid stays, dimmed with a small spinner, while the posters for the first screen
     load and are ready to draw; then the new grid appears at once, with those posters
     already in place (no fade). Never waits more than 3 seconds; the
     rest load as you scroll and fade in. `instant` skips the wait (used to refresh in
     place after closing a title, when the posters are already on the phone). */
  const FIRST_SCREEN = 12;
  function swapGrid(grid, html, instant = false, opening = false) {
    const token = (grid._token || 0) + 1;
    grid._token = token;
    clearTimeout(grid._spin);
    const tmp = document.createElement("template");
    tmp.innerHTML = html;
    const first = [...tmp.content.querySelectorAll("img")].slice(0, FIRST_SCREEN);
    for (const img of first) { img.loading = "eager"; img.classList.add("in"); } // drawn at once, not faded in
    html = tmp.innerHTML;
    const srcs = first.map((i) => i.getAttribute("src"));
    const show = () => {
      if (grid._token !== token) return; // a newer change won
      clearTimeout(grid._spin);
      grid.classList.remove("is-loading");
      grid.innerHTML = html;
      grid._done = token; // this grid is the one on screen now
      for (const img of grid.querySelectorAll("img")) if (img.complete) img.classList.add("in"); // already loaded: show at once, no fade
      if (!instant) { grid.classList.add("fresh"); setTimeout(() => grid.classList.remove("fresh"), 200); }
    };
    if (instant || !srcs.length) return show();
    // Instant when the posters are ready within 0.12 seconds (no spinner). Otherwise the
    // spinner shows, and once shown it stays at least 0.3 seconds so it never flickers.
    const spin = () => { // centred in the tile area: between the top of the grid (or of the screen) and the bottom of the screen
      grid.classList.add("is-loading");
      requestAnimationFrame(() => { // measured once the page is on screen
        const top = Math.max(grid.getBoundingClientRect().top, 0);
        grid.style.setProperty("--spin-top", `${top + (window.innerHeight - top) * 0.4}px`); // 40% down: looks centred to the eye
      });
    };
    let shownAt = 0;
    grid._spin = setTimeout(() => { shownAt = Date.now(); spin(); }, 120);
    // loaded and decoded (ready to draw), kept in memory so the new grid can use them at once
    grid._keep = []; // hold the decoded posters until the next change
    const loads = srcs.map((src) => { const im = new Image(); im.src = src; grid._keep.push(im); return (im.decode ? im.decode() : new Promise((d) => { im.onload = d; })).catch(() => {}).then(() => im); });
    Promise.race([Promise.all(loads), new Promise((done) => setTimeout(done, 3000))])
      .then(() => setTimeout(show, shownAt ? Math.max(0, shownAt + 300 - Date.now()) : 0));
  }

  function renderMyList(instant = false, opening = false) {
    for (const b of document.querySelectorAll(".ml-tab")) {
      const tab = b.dataset.tab;
      b.setAttribute("aria-selected", tab === ml.tab);
    }
    $("#mylist .ml-filters").hidden = !mlTitles(ml.tab).length; // no sort or filters on an empty tab
    const sorts = ML_SORTS[ml.tab];
    $("#ml-sort").innerHTML = sorts.map(([k, l]) => `<option value="${k}" ${ml.sort[ml.tab] === k ? "selected" : ""}>${l}</option>`).join("");
    $("#ml-kind").value = ml.kind;
    $("#ml-kind").classList.toggle("active", ml.kind !== "all");
    if (ml.service !== "all" && !myServices.includes(ml.service)) ml.service = "all";
    $("#ml-services").innerHTML = [{ key: "all", name: "All" }, ...myServices.map(svcInfo).filter(Boolean)].map((s) => `
      <button class="chip" data-ml-service="${esc(s.key)}" aria-pressed="${ml.service === s.key}">
        ${s.color ? `<span class="dot" style="background:${esc(s.color)}"></span>` : ""}${esc(s.name)}
      </button>`).join("");

    const stamp = { list: watchlist, liked: thumbs, watched }[ml.tab]; // likes from before dates were saved sort last
    let items = mlTitles(ml.tab)
      .filter((t) => ml.kind === "all" || t.type === ml.kind)
      .filter((t) => ml.service === "all" || t.services.includes(ml.service));
    const by = ml.sort[ml.tab];
    if (by === "added") items.sort((a, b) => (stamp[b.id].at || "").localeCompare(stamp[a.id].at || ""));
    if (by === "match") { const taste = tasteModel(); items = items.map((t) => ({ t, s: pickScore(t, taste) })).sort((a, b) => b.s - a.s).map((x) => x.t); }
    if (by === "imdb") items.sort((a, b) => (b.imdb ?? -1) - (a.imdb ?? -1));
    if (by === "newest") items.sort((a, b) => latestDate(b).localeCompare(latestDate(a)));
    if (by === "az") items.sort((a, b) => a.title.localeCompare(b.title));

    const grid = $("#ml-grid");
    grid.dataset.row = ML_ROW[ml.tab];
    const def = { key: grid.dataset.row, plain: ml.tab === "watched", forceService: ml.service !== "all" ? ml.service : null };
    // An empty tab: the tab's icon in a soft circle, a short heading, then what to tap
    const EMPTY = {
      list: [BOOKMARK, "Nothing saved yet", "Tap <b>＋ Add to list</b> on any title to save it here."],
      liked: [THUMB, "Nothing liked yet", "Tap <b>Like</b> on any title to see it here."],
      watched: [CHECK, "Nothing watched yet", "Tap <b>Mark watched</b> on any title to see it here."],
    };
    const [icon, head, msg] = EMPTY[ml.tab];
    const none = mlTitles(ml.tab).length
      ? `<p class="ml-empty">Nothing matches these filters</p>`
      : `<div class="ml-empty is-blank"><span class="ml-empty-icon">${icon.replace(/width="13" height="13"/, 'width="28" height="28"')}</span><h3>${head}</h3><p>${msg}</p></div>`;
    swapGrid(grid, items.length ? items.map((t) => cardHtml(t, def)).join("") : none, instant, opening);
  }
  function openMyList(tab = "list") {
    closeStale($("#mylist"));
    ml.tab = tab;
    $("#ml-grid").innerHTML = ""; // don't show the last visit's titles while the new ones load
    renderMyList(false, true);
    showSheet($("#mylist"));
    $("#mylist").scrollTop = 0;
  }

  // ---------------------------------------------------------------- row page
  /* "See all ›" at the end of a home row: the same row in full, three across, with its
     own sort, TV & movies and service filters (starting from the home screen's). It
     starts with 100 titles and adds the next 100 when you're within two screens of the
     end, until the list runs out ("That's everything"). Like the home screen, titles
     you rate stay put until you reopen it. */
  const RP_STEP = 100;
  const RP_FIRST = { picks: "Best match for you", because: "Best match for you", trending: "Most popular", audience: "Audience rating", critics: "Critic rating", new: "Recently added", netflix: "Netflix rank" }; // the row's own order
  const rp = { key: null, sort: "row", kind: "all", service: "all" };
  function rowWith(key, svc, k) { // a home row's definition, computed with the page's filters
    const f0 = filter, k0 = kind;
    filter = svc; kind = k;
    try { return rowDefs().find((d) => d.key === key); } finally { filter = f0; kind = k0; }
  }
  function renderRowPage(opening = false) {
    if (rp.service !== "all" && !myServices.includes(rp.service)) rp.service = "all";
    const def = rowWith(rp.key, rp.service, rp.kind);
    if (!def) return;
    $("#rp-title").textContent = noOrphan(def.title);
    $("#rp-sub").textContent = noOrphan(def.source);
    const sorts = [["row", RP_FIRST[rp.key] || (rp.key.startsWith("g-") ? "Best match for you" : "Default")], ["imdb", "IMDb rating"], ["newest", "Newest release"], ["az", "A–Z"]];
    $("#rp-sort").innerHTML = sorts.map(([k, l]) => `<option value="${k}" ${rp.sort === k ? "selected" : ""}>${l}</option>`).join("");
    $("#rp-kind").value = rp.kind;
    $("#rp-kind").classList.toggle("active", rp.kind !== "all");
    $("#rp-services").innerHTML = [{ key: "all", name: "All" }, ...myServices.map(svcInfo).filter(Boolean)].map((s) => `
      <button class="chip" data-rp-service="${esc(s.key)}" aria-pressed="${rp.service === s.key}">
        ${s.color ? `<span class="dot" style="background:${esc(s.color)}"></span>` : ""}${esc(s.name)}
      </button>`).join("");
    let items = def.items;
    if (rp.sort === "imdb") items = [...items].sort((a, b) => (b.imdb ?? -1) - (a.imdb ?? -1));
    if (rp.sort === "newest") items = [...items].sort((a, b) => latestDate(b).localeCompare(latestDate(a)));
    if (rp.sort === "az") items = [...items].sort((a, b) => a.title.localeCompare(b.title));
    const grid = $("#rp-grid");
    grid.dataset.row = rp.key;
    const cardDef = { ...def, forceService: rp.service !== "all" ? rp.service : null };
    Object.assign(rp, { items, cardDef, shown: Math.min(RP_STEP, items.length) });
    $("#rp-end").hidden = true;
    swapGrid(grid, items.length ? items.slice(0, rp.shown).map((t) => cardHtml(t, cardDef)).join("") : `<p class="ml-empty">Nothing here for these filters</p>`, false, opening);
    if (items.length && rp.shown >= items.length) $("#rp-end").hidden = items.length <= RP_STEP; // only worth saying on a long list
  }
  function rowPageMore() { // near the end: add the next 100
    const page = $("#rowpage"), grid = $("#rp-grid");
    if (!rp.items || rp.shown >= rp.items.length || grid._done !== grid._token) return;
    if (page.scrollTop + page.clientHeight < page.scrollHeight - 2 * page.clientHeight) return;
    const next = rp.items.slice(rp.shown, rp.shown + RP_STEP);
    rp.shown += next.length;
    grid.insertAdjacentHTML("beforeend", next.map((t) => cardHtml(t, rp.cardDef)).join(""));
    if (rp.shown >= rp.items.length) $("#rp-end").hidden = false;
  }
  function openRowPage(key) {
    closeStale($("#rowpage"));
    Object.assign(rp, { key, sort: "row", kind, service: filter });
    $("#rp-grid").innerHTML = "";
    renderRowPage(true);
    showSheet($("#rowpage"));
    $("#rowpage").scrollTop = 0;
  }

  // ---------------------------------------------------------------- search
  /* Search text, simplified the same way for titles and what you type: no accents, "²" reads as
     "2", "&" as "and", and number words as digits, so "fantastic four" finds "The Fantastic 4"
     and "accountant 2" finds "The Accountant²". */
  const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  const norm = (x) => String(x || "").replace(/[\u00b2\u00b3\u00b9\u2070-\u2079]/g, (m) => " " + m).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").trim().split(" ").map((w) => NUMBER_WORDS[w] ?? w).join(" ");
  let searchIndex = null;

  /* Search. Best first:
   *   0-3  the whole search in the title (exact, start, start of a word, anywhere)
   *   4    every word starts a word in the title, in any order ("tyson mike")
   *   5    the words not in the title are in its genres, type, services or description
   *        ("mike tyson comedy", "tyson netflix")
   *   6    the leftover words just describe the kind of title, so they're skipped
   *        ("mike tyson documentary" finds his comedy special)
   *   7    no title words, but the words are genres, types or services
   *        ("documentary", "crime netflix"); descriptions only back up a title match
   * Among equal matches: titles on your services first, then the best known. */
  const DESCRIBING = new Set("documentary documentaries doc docs docuseries docu movie movies film films show shows series tv special specials standup stand up comedy season seasons episode episodes new the a".split(" "));
  function searchTitles(q) {
    const nq = norm(q);
    if (!nq) return [];
    if (!searchIndex || searchIndex.feed !== feed) {
      const typeWords = { movie: "movie film", tv: "tv show series" };
      searchIndex = { feed, items: Object.values(feed.titles).map((t) => ({
        t, n: norm(t.title),
        g: " " + norm([...(t.genres || []), typeWords[t.type] || "", ...t.services.map((k) => svcInfo(k)?.name || k)].join(" ")),
        d: " " + norm(t.overview || ""),
      })) };
    }
    const words = nq.split(" ");
    const startsWord = (text, w) => (" " + text).includes(" " + w);
    const scored = [];
    for (const { t, n, g, d } of searchIndex.items) {
      const x = g + d; // genres, type, services and description
      let rank = -1;
      if (n === nq) rank = 0;
      else if (n.startsWith(nq)) rank = 1;
      else if (startsWord(n, nq)) rank = 2;
      else if (n.includes(nq)) rank = 3;
      else {
        const inTitle = words.filter((w) => startsWord(n, w));
        const rest = words.filter((w) => !startsWord(n, w));
        const realTitle = inTitle.some((w) => !DESCRIBING.has(w)); // "the" alone isn't a title match
        if (!rest.length) rank = 4;
        else if (!realTitle) { if (words.every((w) => DESCRIBING.has(w) || g.includes(" " + w)) && words.some((w) => g.includes(" " + w))) rank = 7; }
        else if (rest.every((w) => x.includes(" " + w))) rank = 5;
        else if (rest.every((w) => DESCRIBING.has(w) || x.includes(" " + w))) rank = 6;
      }
      if (rank >= 0) scored.push({ t, rank, mine: t.services.some((k) => myServices.includes(k)) ? 0 : 1 });
    }
    return scored
      .sort((a, b) => a.rank - b.rank || a.mine - b.mine || (b.t.imdb_votes || 0) - (a.t.imdb_votes || 0))
      .slice(0, 40).map((x) => x.t);
  }

  function renderSearch() {
    const q = $("#search-input").value;
    const res = searchTitles(q);
    $("#search-results").innerHTML = !norm(q)
      ? `<li class="none">Search the ${fmtCount(Object.keys(feed.titles).length)} movies and shows the app tracks across all services</li>`
      : res.length ? res.map((t) => {
          const mine = t.services.filter((k) => myServices.includes(k)).map(svcInfo).filter(Boolean);
          const where = mine.length ? mine.map((s) => s.name).join(", ")
            : t.services.length ? `Not on your services (${t.services.map((k) => svcInfo(k)?.name).filter(Boolean).join(", ")})` : "Not on a tracked service";
          return `<li><button class="result" data-id="${esc(t.id)}">
            <span class="r-poster">${t.poster ? `<img loading="lazy" src="${IMG}w92${esc(t.poster)}" alt="">` : ""}</span>
            <span class="r-text"><span class="r-title">${esc(t.title)}</span>
              <span class="r-sub">${[t.year, t.type === "tv" ? "TV" : "Movie", t.imdb && `IMDb ${t.imdb.toFixed(1)}`].filter(Boolean).map(esc).join(" · ")}</span>
              <span class="r-where ${mine.length ? "" : "not-mine"}">${esc(where)}</span>
              ${thumbs[t.id]?.v > 0 || watchlist[t.id] || isWatched(t) ? `<span class="r-tags">${thumbs[t.id]?.v > 0 ? `<span class="tag">${THUMB}Liked</span>` : ""}${watchlist[t.id] ? `<span class="tag">${BOOKMARK}In your list</span>` : ""}${isWatched(t) ? `<span class="tag">${CHECK}Watched</span>` : ""}</span>` : ""}</span>
          </button></li>`;
        }).join("")
      : `<li class="none">No matches for "${esc(q)}". The app tracks popular, top-rated, new and trending titles, so less-known ones may be missing.</li>`;
  }

  function openSearch() {
    $("#search-input").value = ""; // every visit starts a brand new search
    $("#search-results").scrollTop = 0;
    showSheet($("#search"));
    renderSearch();
    setTimeout(() => $("#search-input").focus(), 50);
  }

  // ---------------------------------------------------------------- settings
  function openSettings(fromWelcome = false) {
    $("#s-intro").hidden = !fromWelcome; // first visit: one line saying services and genres are one step
    $("#service-picker").innerHTML = feed.services.map((s) => `
      <label><input type="checkbox" value="${esc(s.key)}" ${myServices.includes(s.key) ? "checked" : ""}>
        <span class="dot" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${esc(s.color)}"></span>${esc(s.name)}</label>`).join("");
    renderGenres();
    renderHow();
    renderWeights();
    showLastBackup();
    renderUpdated();
    const s = $("#settings");
    if (!s.open) {
      showSheet(s);
      s.scrollTop = 0; // always start at the top when Settings is opened
    }
  }



  // ---------------------------------------------------------------- genres
  /* Genres in the current data, most common first. */
  function allGenres() {
    const count = {};
    for (const t of Object.values(feed.titles)) for (const g of t.genres || []) count[g] = (count[g] || 0) + 1;
    for (const g of Object.keys(genrePrefs)) count[g] = count[g] || 0; // keep saved ones visible
    return Object.keys(count).sort((a, b) => count[b] - count[a] || a.localeCompare(b));
  }

  function renderGenres() {
    $("#genre-picker").innerHTML = allGenres().map((g) => {
      const v = genrePrefs[g] || 0;
      return `<div class="genre ${v > 0 ? "liked" : v < 0 ? "disliked" : ""}">
        <span class="g-name">${esc(g)}</span>
        <button class="g-btn up" data-genre="${esc(g)}" data-v="1" aria-pressed="${v > 0}" aria-label="Like ${esc(g)}">👍</button>
        <button class="g-btn down" data-genre="${esc(g)}" data-v="-1" aria-pressed="${v < 0}" aria-label="Dislike ${esc(g)}">👎</button>
      </div>`;
    }).join("");
  }

  function setGenre(g, v) {
    if (genrePrefs[g] === v) delete genrePrefs[g];
    else genrePrefs[g] = v;
    save(STORE.genres, genrePrefs);
    renderGenres();
    renderWeights();
    homeStale = true; // the home screen updates when Settings closes
    if (Object.keys(genrePrefs).length) dismissGenreTip();
  }

  // ---------------------------------------------------------------- how it's calculated
  /* Plain-language explanations, built from the live settings in config.json. */
  /* Bar chart in the same style as the Top Picks weights. Each item:
   * { name, src, value (0-1 for bar length), label (text on the right) } */
  const barsHtml = (items) => `<ul class="weights">${items.map((it) => `
    <li><div class="w-top"><span><span class="w-name">${esc(it.name)}</span>${it.src ? `<br><span class="w-src">${esc(it.src)}</span>` : ""}</span>
      <span class="w-pct">${esc(it.label)}</span></div>
      <div class="w-bar"><span style="width:${(Math.max(0, Math.min(1, it.value)) * 100).toFixed(1)}%"></span></div></li>`).join("")}</ul>`;
  const mixBars = (parts) => barsHtml(parts.map(([name, src, share]) => ({ name, src, value: share, label: `${Math.round(share * 100)}%` })));
  // the "New & recent" score for a title of a given age, using the live curve
  const scoreAtAge = (days) => {
    const full = recentFullDays(), zero = recentZeroDays();
    return days <= full ? 100 : Math.max(0, 100 * (1 - (days - full) / (zero - full)));
  };
  const ageText = (days) => (days % 365 === 0 ? `${days / 365} year${days === 365 ? "" : "s"}` : `${Math.round(days / 30)} months`);
  /* How Top Picks works: shown in Settings and on the full-screen page behind the
     "How it works ›" link next to "Top picks for you". The chart is filled in by renderWeights(). */
  function picksHowHtml() {
    return `
        <p>Every title on your services gets a score from 0 to 100 for each signal, and these weights combine into a <b>match score</b>. These percentages shift as you rate titles and like genres.</p>
        <ul class="weights js-weights"></ul>
        <p class="weights-note js-weights-note"></p>
        <p>If a title is missing a signal (for example, no critic reviews), that signal is skipped for that title and the others are scaled up to fill the gap. Titles you've marked watched or Not for me are left out, and so are titles with fewer than ${fmtCount(picksMinVotes())} IMDb votes, so brand-new or little-known titles with no real rating yet can't top the list.</p>
        <p>Open any title and scroll to <b>Why this pick</b> to see its exact numbers.</p>`;
  }
  function openHowPicks() {
    $("#howpicks-body").innerHTML = picksHowHtml();
    renderWeights();
    showSheet($("#howpicks"));
    $("#howpicks").scrollTop = 0;
  }
  function renderHow() {
    const w = feed.weights;
    const t = feed.row_tilt || { min_imdb_votes: 20000, audience_recency: 0.35, critics_recency: 0.35 };
    const p = (x) => `${Math.round(x * 100)}%`;
    const votes = fmtCount(t.min_imdb_votes);
    const trendVotes = fmtCount(t.trending_min_imdb_votes ?? 5000);
    const items = [
      ["Top picks for you", picksHowHtml()],
      ["Trending now", `
        ${(() => {
          const r = t.trending_recency ?? 0.25, sh = t.trending_tmdb_share ?? 0.7;
          return mixBars([
            ["TMDB trending", "How many people are looking it up today", (1 - r) * sh],
            ["Trakt watchers", "How many Trakt users are watching right now", (1 - r) * (1 - sh)],
            ["New & recent", "Newest releases count most", r],
          ]);
        })()}
        <p>TMDB's #1 trending title scores 100. Trakt counts are scaled so 10 vs 100 watchers counts as much as 100 vs 1,000.</p>
        <p>Movies and TV are scaled separately, so smaller movie audiences aren't compared with TV's. Only titles with ${trendVotes}+ IMDb votes are shown. Updated every 2 hours.</p>`],
      ["Top rated by audiences", `
        ${mixBars([["IMDb rating", "Adjusted for vote count", 1 - t.audience_recency], ["New & recent", "Newest releases count most", t.audience_recency]])}
        <p>Only titles with ${votes}+ IMDb votes.</p>
        <p>The IMDb rating is adjusted for vote count: titles with few votes are pulled toward the average, so a handful of 10/10 votes can't top the list.</p>`],
      ["Critics' favorites", `
        ${mixBars([["Critic score", "Rotten Tomatoes and Metacritic", 1 - t.critics_recency], ["New & recent", "Newest releases count most", t.critics_recency]])}
        <p>Only titles with ${votes}+ IMDb votes.</p>
        <p>The critic score is the average of Rotten Tomatoes (critics, not audience) and Metacritic, from OMDb, with MDBList filling in what OMDb lacks (most TV shows). Titles with neither are left out.</p>`],
      ["New on your services", `
        <p>Titles from the last 30 days, newest first: new movies, new seasons of shows, and titles that just arrived on one of your services. Streaming availability comes from TMDB, provided by JustWatch.</p>`],
      ["Netflix Top 10", `
        <p>Netflix's own official list of its most-watched shows and films in the US, published weekly. Shown only when the <b>Netflix</b> filter is selected, and not used in any ranking, since other services don't publish equivalent numbers.</p>`],
      ["Because you liked…", `
        <p>Once you've liked or saved a title, a row right below Your library shows similar shows and movies (from TMDB), best matches for you first, with newer titles leading. It's about one title at a time: your likes first ("Because you liked…"), newest first, then titles on your watchlist ("More like…"). It moves on to the next one the first time you open the app each day. If none has enough similar titles yet, the row is "Based on your favorites" and mixes them together. Titles you've liked, watched or marked Not for me are left out, and watched titles only count when you've liked them.</p>`],
      ["Genre picks and hidden gems", `
        <p><b>Genre rows</b> like "Crime picks for you" come from genres you 👍 in <b>Genres</b> (or, without any, from titles you've liked), ordered by your match score like Top Picks. You get one or two, different genres each day. Very broad genres like Drama are skipped when you like others.</p>
        <p><b>New seasons:</b> when a show you liked or marked watched gets a new season, it goes to the front of Top Picks with a "New season" label for 2 weeks after the premiere (up to 3 shows, newest first). Marking it watched ends that early.</p>
        <p><b>Hidden gems:</b> the 10th spot in Top Picks (and every 10th from #30 in "See all") holds a title critics and audiences rate very highly that isn't trending or widely watched, to mix things up. Never from a genre you 👎. Once you've seen one for a couple of days, another takes its place.</p>`],
      ["Keeping rows fresh", `
        <p>Titles you keep scrolling past make room for others. Each row keeps its own count (and "Because you liked…" keeps one for each title it's about): from the 3rd day you see a title in a row, it moves 5 places down that row each day, so the first few titles change every couple of days. It only moves in rows where you've seen it, so each row keeps its own ranking until you look at it. After 2 weeks out of sight in that row, it's back in its usual spot. Every title moves along, including ones you've liked or saved (they're always in Your library). Your library and the Netflix Top 10 aren't affected.</p>`],
      ["Signal: Your taste", `
        <p>Built from your 👍/👎 on titles and your 👍/👎 on genres in <b>Genres</b>. Starts at 50 (neutral). Each 👍 on a title raises its genres, common ones less (Drama about a quarter as much as a rare genre), so one liked drama doesn't fill Top Picks with dramas. A 👎 (Not for me) on a title doesn't lower its genres, since it's usually about that title, not the whole genre; use <b>Genres</b> for that. A genre you set in <b>Genres</b> counts like two title thumbs. Titles TMDB lists as similar to ones you liked get a boost, and similar to ones you marked Not for me a drop.</p>
        <p>Not counted until you rate something or pick a genre.</p>
        <p>Genres you 👎 in <b>Genres</b> apply to every row: titles in those genres move to the end, after everything else (unless they're also in a genre you 👍). Your library, "Because you liked…" (it's about a title you picked) and the Netflix Top 10 aren't affected.</p>`],
      ["Signal: New & recent", `
        <p>Score by how long ago a title came out:</p>
        ${barsHtml([["Up to 3 months", 90], ["6 months", 182], ["1 year", 365], ["18 months", 547], ["2 years", 730], ["3 years", 1095]]
          .map(([name, days]) => { const v = Math.round(scoreAtAge(days)); return { name, value: v / 100, label: String(v) }; }))}
        <p>Full credit (100) for titles released or premiered in the last ${ageText(recentFullDays())}, then fading steadily to 0 at ${ageText(recentZeroDays())} old (for example, a 1-year-old title scores ${Math.round(100 * (1 - (365 - recentFullDays()) / (recentZeroDays() - recentFullDays())))}). A new season of an older show counts ${seasonCredit() === 0.25 ? "a quarter" : seasonCredit() === 0.5 ? "half" : Math.round(seasonCredit() * 100) + "%"}, so long-running shows don't look brand new every season. Arriving on a service in the last 30 days counts fully for a recent title, and ${oldArrivalCredit() === 0.25 ? "a quarter" : Math.round(oldArrivalCredit() * 100) + "%"} for an older one (over ${ageText(recentZeroDays())} old), so a classic newly added to a service shows in New on your services without outranking new releases.</p>`],
      ["Signal: Audience, Critics, Trending", `
        <p><b>Audience</b> is the vote-adjusted IMDb rating (5.0 or lower scores 0, 9.0 or higher scores 100). <b>Critics</b> is the Rotten Tomatoes / Metacritic average. <b>Trending</b> is the TMDB/Trakt blend from the Trending now row (without that row's recency share, since New &amp; recent is its own signal).</p>`],
      ["Watchlist & watched", `
        <p><b>＋ Add to list</b> on any title adds it to your watchlist, shown in the "Your library" row right below Top Picks, newest first. That row always shows everything you've saved, whatever the service and TV & movies filters are set to; its "See all" page has its own filters. <b>Mark watched</b> hides a title from every row except "Your library" and the Netflix Top 10, where it shows a "Watched" badge. It doesn't take the title off your watchlist. A watched series comes back if a new season premieres after you marked it. <b>👎 Not for me</b> hides a title from the same rows. Titles you like stay in Top Picks. Nothing moves while you're browsing: the rows update the next time you open the app, change a filter or close Settings. All are saved on this phone and included in backups. To undo any of them, open the title (search finds watched titles too) and tap the button again.</p>`],
    ];
    $("#how").innerHTML = items.map(([title, body]) => `<details><summary>${esc(title)}</summary><div class="how-body">${body}</div></details>`).join("");
  }

  // ---------------------------------------------------------------- weights
  const SIGNALS = {
    audience: { name: "Audience rating", src: "IMDb, adjusted for vote count" },
    taste: { name: "Your taste", src: "Your 👍 and 👎 on titles, plus genres you like" },
    buzz: { name: "Trending", src: "TMDB trending 70% + Trakt watchers 30%" },
    critic: { name: "Critics", src: "Rotten Tomatoes and Metacritic" },
    fresh: { name: "New & recent", src: "Newest releases count most, fading over 3 years" },
  };
  const pct = (x) => `${Math.round(x * 100)}%`;

  /* Shows the weights that apply to this viewer right now: until they rate
   * something or pick a genre, "Your taste" is skipped and the others are scaled up. */
  function renderWeights() {
    const w = feed.weights;
    const rated = hasTaste();
    const active = Object.keys(w).filter((k) => rated || k !== "taste");
    const total = active.reduce((s, k) => s + w[k], 0) || 1;
    const html = Object.keys(w).map((k) => {
      const on = active.includes(k);
      const share = on ? w[k] / total : 0;
      const s = SIGNALS[k] || { name: k, src: "" };
      return `<li class="${on ? "" : "off"}">
        <div class="w-top"><span><span class="w-name">${esc(s.name)}</span><br><span class="w-src">${esc(s.src)}</span></span>
          <span class="w-pct">${on ? pct(share) : "0%"}</span></div>
        <div class="w-bar"><span style="width:${(share * 100).toFixed(1)}%"></span></div>
      </li>`;
    }).join("");
    const note = rated ? ""
      : `Your taste will count for ${pct(w.taste / Object.values(w).reduce((a, b) => a + b, 0))} once you rate a title or like a genre; until then the other signals are scaled up to fill the gap.`;
    for (const ul of document.querySelectorAll(".js-weights")) ul.innerHTML = html; // Settings and the Top Picks page
    for (const p of document.querySelectorAll(".js-weights-note")) p.textContent = note;
  }

  // ---------------------------------------------------------------- backup
  function backupStatus(text, kind = "") {
    const el = $("#backup-status");
    el.textContent = text;
    el.className = `hint backup-status ${kind}`;
  }

  function showLastBackup() {
    const last = load(STORE.lastBackup, null);
    const n = Object.keys(thumbs).length + Object.keys(watchlist).length + Object.keys(watched).length;
    backupStatus(last
      ? `Last backup: ${new Date(last).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}.`
      : n ? `No backup yet. Your ratings and lists are saved only on this phone.` : "");
  }

  async function saveBackup() {
    const data = { app: BACKUP_APP, version: 3, saved_at: new Date().toISOString(), services: myServices, thumbs, genres: genrePrefs, watchlist, watched };
    const name = `tivvy-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const file = new File([JSON.stringify(data, null, 1)], name, { type: "application/json" });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        // iPhone/Android: opens the share sheet (Save to Files, email, etc.)
        await navigator.share({ files: [file] }); // file only: a title is saved by some apps (like Google Drive) as an extra text file
      } else {
        const url = URL.createObjectURL(file);
        const a = Object.assign(document.createElement("a"), { href: url, download: name });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      }
      save(STORE.lastBackup, data.saved_at);
      showLastBackup();
    } catch (e) {
      if (e && e.name === "AbortError") return; // share sheet closed without saving
      backupStatus("Couldn't save the backup. Please try again.", "err");
    }
  }

  /* "Share Tivvy" in Settings: the iPhone share sheet (where the browser has one) and
     Copy link, which says "✓ Copied" for 2 seconds. Shares the app's public address. */
  function wireShare() {
    const url = document.querySelector('meta[property="og:url"]')?.content || location.origin + location.pathname;
    $("#share-url").textContent = url.replace(/^https:\/\//, "").replace(/\/$/, "");
    const share = $("#share-app"), copy = $("#copy-link");
    share.hidden = typeof navigator.share !== "function";
    share.addEventListener("click", () => navigator.share({ title: "Tivvy", url }).catch(() => {})); // closed without sharing: nothing to do
    let timer;
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(url); } catch {
        const box = Object.assign(document.createElement("textarea"), { value: url }); // older browsers
        document.body.append(box); box.select(); document.execCommand("copy"); box.remove();
      }
      copy.textContent = "✓ Copied";
      clearTimeout(timer);
      timer = setTimeout(() => { copy.textContent = "Copy link"; }, 2000);
    });
  }

  async function restoreBackup(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.app !== BACKUP_APP || typeof data.thumbs !== "object") throw new Error("not a backup");
      const valid = Object.entries(data.thumbs).filter(([, r]) => r && (r.v === 1 || r.v === -1) && r.title);
      for (const [id, r] of valid) thumbs[id] = r;
      const known = (data.services || []).filter((k) => svcInfo(k));
      myServices = [...new Set([...myServices, ...known])];
      const genres = Object.entries(data.genres || {}).filter(([, v]) => v === 1 || v === -1);
      for (const [g, v] of genres) genrePrefs[g] = v;
      const okEntry = ([, r]) => r && typeof r.title === "string";
      const wl = Object.entries(data.watchlist || {}).filter(okEntry);
      const wd = Object.entries(data.watched || {}).filter(okEntry);
      for (const [id, r] of wl) watchlist[id] = r;
      for (const [id, r] of wd) watched[id] = r;
      save(STORE.watchlist, watchlist);
      save(STORE.watched, watched);
      save(STORE.thumbs, thumbs);
      save(STORE.genres, genrePrefs);
      save(STORE.services, myServices);
      openSettings();
      servicesChanged = true; // the home screen updates when Settings closes
      const nG = genres.length;
      backupStatus(`Restored ${valid.length} rating${valid.length === 1 ? "" : "s"}, ${nG} genre${nG === 1 ? "" : "s"}, ${wl.length} watchlist title${wl.length === 1 ? "" : "s"}, ${wd.length} watched title${wd.length === 1 ? "" : "s"} and ${known.length} service${known.length === 1 ? "" : "s"}.`, "ok");
    } catch {
      backupStatus("That file isn't a Tivvy backup.", "err");
    }
  }

  function goHome() {
    if (!feed) return;
    for (const d of document.querySelectorAll("dialog")) if (d.open) closeSheet(d);
    window.scrollTo({ top: 0 });
    for (const s of document.querySelectorAll(".scroller")) s.scrollLeft = 0;
  }

  /* "See all" (and the Your library page) always opens fresh, on top of the home screen:
     any title screen or other page left open from before is closed first, so closing
     the page never reveals an old title underneath. */
  function closeStale(keep) {
    for (const d of document.querySelectorAll("dialog")) if (d.open && d !== keep) closeSheet(d);
  }
  function showSheet(d) {
    if (d.open) return;
    if (typeof d.showModal === "function") d.showModal();
    else d.setAttribute("open", "");
    openOrder = [...openOrder.filter((x) => x !== d), d];
    placeBanners();
  }
  /* Open pages and sheets sit in a layer above the rest of the page, and block taps outside
     themselves, which would hide the bottom banners ("Update available", "Marked not for
     me") or make Undo untappable. So the banners live inside whichever page or sheet was
     opened last (so they can be tapped), and are shown as popovers in the top layer (so they
     stay pinned to the bottom of the screen: inside a page alone, iPhone let them scroll
     away with the page). Browsers without popovers just get the first part. */
  let openOrder = [];
  const CAN_POP = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";
  function raise(el) { // show (or bring to the front) in the top layer
    if (!CAN_POP) return;
    if (!el.hasAttribute("popover")) el.setAttribute("popover", "manual");
    if (el.matches(":popover-open")) el.hidePopover();
    el.showPopover();
  }
  function lower(el) { if (CAN_POP && el.matches(":popover-open")) el.hidePopover(); }
  function placeBanners() {
    openOrder = openOrder.filter((d) => d.open);
    const ub = $("#update-banner"), nb = $("#undo-banner");
    const host = openOrder[openOrder.length - 1] || document.body;
    if (ub.parentElement !== host) host.append(ub, nb); // together: the Undo banner sits above the update banner
    for (const b of [ub, nb]) if (!b.hidden) raise(b); // (moving a banner takes it out of the top layer)
  }
  function closeSheet(d) {
    if (typeof d.close === "function") d.close();
    else d.removeAttribute("open");
    if (d.id === "settings") applyServiceChanges();
  }
  /* Changes waiting for the home screen are applied when Settings closes. Redrawing
     behind the open sheet made the screen flash on the first and last service pick. */
  let servicesChanged = false;
  function applyServiceChanges() {
    if (servicesChanged) { servicesChanged = false; render(); }
    else if (homeStale) render(true);
  }

  // ---------------------------------------------------------------- events
  function wire() {
    $("#filters").addEventListener("click", (e) => {
      const b = e.target.closest("[data-filter]");
      if (!b) return;
      filter = b.dataset.filter;
      save(STORE.filter, filter);
      renderInPlace();
    });
    $("#kind-select").addEventListener("change", (e) => {
      kind = e.target.value;
      save(STORE.kind, kind);
      renderInPlace();
    });
    // Start loading a title's cast as soon as a finger touches its poster, before the tap opens it
    document.addEventListener("pointerdown", (e) => {
      const id = e.target.closest?.("[data-id]")?.dataset.id;
      const t = id && feed?.titles?.[id];
      if (t && !t.cast && (!feed.cast_flags || t.has_cast)) prefetchCast(id);
    }, { passive: true, capture: true });
    $("#rows").addEventListener("click", (e) => {
      const setBtn = e.target.closest("[data-open-settings]");
      if (setBtn) return openSettings(setBtn.dataset.openSettings === "welcome");
      const rowBtn = e.target.closest("[data-open-row]");
      if (rowBtn) return openRowPage(rowBtn.dataset.openRow);
      const libBtn = e.target.closest("[data-lib-tab]");
      if (libBtn) { if (libBtn.dataset.libTab !== libTab) { libTab = libBtn.dataset.libTab; updateWatchlistRow(true); } return; }
      const mlBtn = e.target.closest("[data-open-mylist]");
      if (mlBtn) return openMyList(mlBtn.dataset.openMylist || "list");
      if (e.target.closest("[data-how-picks]")) return openHowPicks();
      const gt = e.target.closest("[data-genre-tip]");
      if (gt) {
        dismissGenreTip();
        if (gt.dataset.genreTip === "pick") openSettings(); // opens at the top; genres are right below services
        return;
      }
      const c = e.target.closest(".card");
      if (c) { lastCardRow = c.closest("section.row"); openDetails(c.dataset.id); }
    });
    $("#details").addEventListener("click", (e) => {
      const id = $("#details").dataset.id;
      const b = e.target.closest("[data-thumb]");
      if (b) return setThumb(id, Number(b.dataset.thumb));
      if (e.target.closest("[data-watchlist]")) return toggleWatchlist(id);
      if (e.target.closest("[data-watched]")) return toggleWatched(id);
    });
    $("#open-settings").addEventListener("click", () => feed && openSettings());
    $("#open-search").addEventListener("click", () => feed && openSearch());
    $("#search-input").addEventListener("input", renderSearch);
    $("#search-input").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
    $("#details").addEventListener("click", (e) => {
      if (e.target.closest("[data-tip-ok]")) dismissRateTip();
    });
    $("#details").addEventListener("close", () => $("#rate-tip")?.remove()); // not dismissed: it comes back next time
    for (const d of document.querySelectorAll("dialog")) d.addEventListener("close", placeBanners);
    $("#details").addEventListener("close", leaveOnClose);
    $("#undo-btn").addEventListener("click", undoRemoval);
    $("#mylist").addEventListener("click", (e) => {
      const tab = e.target.closest("[data-tab]");
      if (tab) { ml.tab = tab.dataset.tab; renderMyList(); return; }
      const svc = e.target.closest("[data-ml-service]");
      if (svc) { ml.service = svc.dataset.mlService; renderMyList(); return; }
      const c = e.target.closest(".card");
      if (c) { lastCardRow = null; openDetails(c.dataset.id); }
    });
    // Closing a title opened from Your list updates the page right away, so each tab
    // shows exactly what belongs there: removed titles leave "In your list", titles
    // marked watched move to Watched, and un-marked ones go back to the list (if listed).
    // (closing a title opened from the Your library page redraws it: see leaveOnClose)
    $("#ml-sort").addEventListener("change", (e) => { ml.sort[ml.tab] = e.target.value; renderMyList(); });
    $("#rowpage").addEventListener("click", (e) => {
      const svc = e.target.closest("[data-rp-service]");
      if (svc) { rp.service = svc.dataset.rpService; renderRowPage(); return; }
      const c = e.target.closest(".card");
      if (c) { lastCardRow = null; openDetails(c.dataset.id); }
    });
    $("#rowpage").addEventListener("scroll", rowPageMore, { passive: true });
    $("#rp-sort").addEventListener("change", (e) => { rp.sort = e.target.value; renderRowPage(); $("#rowpage").scrollTop = 0; });
    $("#rp-kind").addEventListener("change", (e) => { rp.kind = e.target.value; renderRowPage(); });
    $("#ml-kind").addEventListener("change", (e) => { ml.kind = e.target.value; renderMyList(); });
    $("#search-results").addEventListener("click", (e) => {
      const r = e.target.closest(".result");
      if (r) { lastCardRow = null; openDetails(r.dataset.id); }
    });
    $("#service-picker").addEventListener("change", () => {
      myServices = [...$("#service-picker").querySelectorAll("input:checked")].map((i) => i.value);
      save(STORE.services, myServices);
      servicesChanged = true; // the home screen is redrawn when Settings closes, so it doesn't flash behind the sheet
    });
    $("#settings").addEventListener("close", applyServiceChanges);
    $("#genre-picker").addEventListener("click", (e) => {
      const b = e.target.closest("[data-genre]");
      if (b) setGenre(b.dataset.genre, Number(b.dataset.v));
    });
    $("#backup-save").addEventListener("click", saveBackup);
    wireShare();
    $("#backup-restore").addEventListener("click", () => $("#backup-file").click());
    $("#backup-file").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) restoreBackup(f);
      e.target.value = "";
    });
    for (const d of document.querySelectorAll("dialog")) {
      d.addEventListener("click", (e) => {
        if (e.target === d || e.target.closest("[data-close]")) closeSheet(d);
      });
    }
    // Coming back after a while (or reopening from a link or the home screen)
    // starts at the main screen instead of wherever the app was left.
    let hiddenAt = null;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt && Date.now() - hiddenAt >= RESET_AFTER_MS) { goHome(); useNewDataOnReturn(); }
      hiddenAt = null;
      if (homeStale && !document.querySelector("dialog[open]")) render(true);
      checkForNewData(); // newer data is kept for the next time you come back
      checkForUpdate();
    });
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) { goHome(); useNewDataOnReturn(); } // restored from the browser's back/forward cache
    });
    setInterval(renderUpdated, 60000);
    setInterval(checkForUpdate, 30 * 60000);
    $("#update-refresh").addEventListener("click", applyUpdate);
  }

  // ---------------------------------------------------------------- updates
  /* Each publish stamps index.html with a version and writes version.json.
   * If the published version is newer than the one running, offer a refresh. */
  const APP_VERSION = document.querySelector('meta[name="app-version"]')?.content || "dev";
  let latestVersion = null;
  async function checkForUpdate() {
    if (APP_VERSION === "dev") return;
    try {
      const res = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return;
      const { version } = await res.json();
      if (version && version !== APP_VERSION) {
        latestVersion = version;
        // Already refreshed for this version: this is just the phone's saved
        // copy (kept up to 10 minutes), which updates itself, so don't ask again.
        if (load(STORE.refreshedTo, null) === version) return;
        const ub = $("#update-banner");
        if (ub.hidden) { ub.hidden = false; raise(ub); ub.offsetWidth; ub.classList.add("in"); } // fades in, above any open page
      }
    } catch { /* offline: try again later */ }
  }
  function applyUpdate() {
    save(STORE.refreshedTo, latestVersion);
    // A new address skips any cached copy of the old version.
    location.replace(`${location.pathname}?v=${encodeURIComponent(latestVersion || Date.now())}`);
  }

  // ---------------------------------------------------------------- start
  /* Data: the app opens with the newest data already saved on the phone (so a launch never
     waits for the download), and checks for newer data in the background. Newer data is used:
     behind the launch screen if it arrives while that's still showing, or else the next time
     you come back after 2 minutes or more (when the home screen starts fresh anyway), with a
     quick fade. Never while you're looking at the screen. The very first launch, with nothing
     saved yet, waits for the download. */
  const DATA_CACHE = "tivvy-data";
  let pendingFeed = null; // newer data downloaded while you were looking: used next time you come back
  async function savedCopy(key) {
    try { return await (await caches.open(DATA_CACHE)).match(key); } catch { return null; }
  }
  async function saveCopy(key, res) {
    try { await (await caches.open(DATA_CACHE)).put(key, res.clone()); } catch { /* no saved copy: next launch downloads */ }
  }
  // Weights come from config.json when available, so a change there takes effect without
  // waiting for the next data refresh (a saved copy is used at launch, the new one next time).
  function withConfig(data, cfg) {
    if (cfg && cfg.weights) data.weights = cfg.weights;
    if (cfg && cfg.row_tilt) data.row_tilt = cfg.row_tilt;
    if (cfg?.ranking?.row_length) data.row_length = cfg.ranking.row_length;
    if (cfg && cfg.rotation) data.rotation = cfg.rotation;
    return data;
  }
  async function loadSavedFeed() {
    const res = await savedCopy("feed");
    if (!res) return null;
    try {
      const data = await res.json();
      const cfg = await savedCopy("config");
      if (cfg) withConfig(data, await cfg.json().catch(() => null));
      return data;
    } catch { return null; }
  }
  // ifChanged: ask the server whether the data changed since the saved copy (by its version tag);
  // if not, nothing is downloaded and this returns null.
  async function downloadFeed(ifChanged = false) {
    const headers = {};
    if (ifChanged) {
      const saved = await savedCopy("feed");
      const tag = saved?.headers.get("etag"), modified = saved?.headers.get("last-modified");
      if (tag) headers["If-None-Match"] = tag;
      else if (modified) headers["If-Modified-Since"] = modified;
    }
    const res = await fetch("data/feed.json", Object.keys(headers).length ? { cache: "no-store", headers } : { cache: "no-cache" });
    if (res.status === 304) return null; // unchanged: nothing downloaded
    if (!res.ok) throw new Error(res.status);
    await saveCopy("feed", res);
    const data = await res.json();
    try {
      const cfg = await fetch("config.json", { cache: "no-cache" });
      if (cfg.ok) { await saveCopy("config", cfg); withConfig(data, await cfg.json()); }
    } catch {
      const saved = await savedCopy("config");
      if (saved) withConfig(data, await saved.json().catch(() => null));
    }
    return data;
  }
  const launchScreenShowing = () => document.documentElement.classList.contains("settling");
  function useFeed(next) {
    feed = next;
    pendingFeed = null;
    refreshSaved();
    render();
  }
  // Check for newer data in the background; never redraw what you're looking at
  async function checkForNewData() {
    try {
      const next = await downloadFeed(true);
      if (!next) return;
      const have = pendingFeed || feed;
      if (have && next.generated_at <= have.generated_at) return;
      if (launchScreenShowing()) {
        useFeed(next); // behind the launch screen: unseen
        trackFirstScreen();
      } else {
        pendingFeed = next;
      }
    } catch { /* offline: keep what we have */ }
  }
  // Back after 2 minutes or more: the home screen starts fresh, with newer data if there is some
  function useNewDataOnReturn() {
    if (!pendingFeed) return;
    const rows = $("#rows");
    rows.style.transition = "none";
    rows.style.opacity = "0";
    useFeed(pendingFeed);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      rows.style.transition = "opacity .15s ease";
      rows.style.opacity = "";
    }));
  }

  async function start() {
    // Tidy the address after an update refresh (drop ?v=...)
    if (location.search.includes("v=")) history.replaceState(null, "", location.pathname);
    checkForUpdate();
    myServices = load(STORE.services, []);
    thumbs = load(STORE.thumbs, {});
    genrePrefs = load(STORE.genres, {});
    watched = load(STORE.watched, {});
    watchlist = load(STORE.watchlist, {});
    seen = load(STORE.seen, {});
    filter = load(STORE.filter, "all");
    kind = ["all", "tv", "movie"].includes(load(STORE.kind, "all")) ? load(STORE.kind, "all") : "all";
    wire();
    feed = await loadSavedFeed();
    const fromSaved = !!feed;
    if (!feed) {
      try {
        feed = await downloadFeed(); // first launch (nothing saved yet): wait for the download
      } catch {
        $("#rows").innerHTML = `<div class="notice"><b>No data yet.</b><br>The refresh job hasn't produced any results. Once it has run on GitHub, reload this page.</div>`;
        firstScreen.done();
        return;
      }
    }
    myServices = myServices.filter((k) => svcInfo(k));
    refreshSaved();
    tidySeen();
    render();
    trackFirstScreen();
    // Check for newer data once the first screen's posters are in (at most 1.5 seconds), so the
    // check doesn't slow them down
    if (fromSaved) Promise.race([firstScreen.ready, new Promise((done) => setTimeout(done, 1500))]).then(checkForNewData);
  }
  /* The launch screen waits for the posters on the first screen (see revealWhenReady). If newer
     data is switched in behind it, it waits for the new first screen's posters instead. */
  const firstScreen = { token: 0, resolved: false };
  firstScreen.ready = new Promise((done) => (firstScreen.done = () => { firstScreen.resolved = true; done(); }));
  function trackFirstScreen() {
    if (firstScreen.resolved) {
      firstScreen.resolved = false;
      firstScreen.ready = new Promise((done) => (firstScreen.done = () => { firstScreen.resolved = true; done(); }));
    }
    const token = ++firstScreen.token;
    requestAnimationFrame(() => {
      const h = innerHeight;
      const onScreen = [...document.querySelectorAll("#rows .scroller")].filter((s) => { const r = s.getBoundingClientRect(); return r.top < h && r.bottom > 0; });
      const posters = onScreen.flatMap((s) => [...s.querySelectorAll(":scope > .card .poster img")].slice(0, ROW_GROUP));
      Promise.all(posters.map(whenLoaded)).then(() => {
        if (token !== firstScreen.token) return; // a newer first screen replaced this one
        firstScreen.done();
      });
    });
  }

  /* iPhone home-screen apps: on a fresh launch iOS can add the status-bar
   * space twice (the header sits too low) until its next layout pass, which
   * happens on a scroll or when you leave and come back. Trigger that layout
   * pass ourselves a few times in the first second: a 1pt scroll and back,
   * plus a forced re-layout. Only when at the top, so a real scroll is kept. */
  try { localStorage.removeItem("wtw.launchLog"); } catch {} // the temporary launch log (removed Nov 2026)
  function settleLayout() {
    if (window.scrollY > 1) return;
    window.scrollTo(0, 1);
    requestAnimationFrame(() => {
      window.scrollTo(0, 0);
      const h = document.querySelector("header.top");
      if (h) { h.style.transform = "translateZ(0)"; void h.offsetHeight; h.style.transform = ""; }
    });
  }
  function settleSoon() {
    [50, 150, 300].forEach((ms) => setTimeout(settleLayout, ms));
    // Show the logo from 0.4 seconds, once its spot has held still for 8 frames in a row.
    // (The launch screen is sized to the phone's screen, not the page, so iOS fixing the
    // page height late, sometimes after a second, no longer moves it; see index.html.)
    // If it never holds still by 1.6 seconds, skip the logo and just reveal the app. The
    // app fades in 0.75 seconds after the logo appears, or, if the posters on the first
    // screen haven't downloaded yet, as soon as they have (at most 1 second more).
    const splash = document.getElementById("splash"), svg = splash?.querySelector("svg");
    if (!svg) { setTimeout(revealWhenReady, 1150); return; }
    const start = performance.now();
    let last = null, still = 0;
    const check = () => {
      if (!document.documentElement.classList.contains("settling")) return;
      const t = performance.now() - start;
      const r = svg.getBoundingClientRect();
      const spot = `${Math.round(r.top)},${Math.round(r.left)}`;
      still = spot === last ? still + 1 : 0;
      last = spot;
      if (t >= 400 && still >= 8) {
        splash.classList.add("ready");
        setTimeout(revealWhenReady, 750);
      } else if (t >= 1600) revealWhenReady(); // never settled: skip the logo
      else requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }
  // Reveal the app once the first screen's posters are ready, so you land on a complete screen;
  // never wait more than 1 second for them (late posters fade in as usual).
  function revealWhenReady() {
    const giveUp = new Promise((done) => setTimeout(() => done("stopped waiting after 1 second"), 1000));
    const wait = () => {
      const ready = firstScreen.ready;
      Promise.race([ready.then(() => "posters ready"), giveUp]).then((why) => {
        if (why === "posters ready" && ready !== firstScreen.ready) return wait(); // newer data switched in: wait for its posters
        revealApp();
      });
    };
    wait();
  }
  // fade the logo out and the app in (home-screen launch only)
  function revealApp() {
    const root = document.documentElement;
    if (!root.classList.contains("settling")) return;
    const splash = document.getElementById("splash");
    if (splash) {
      splash.classList.add("leaving");
      setTimeout(() => splash.remove(), 250);
    }
    root.classList.remove("settling");
  }
  // safety net: never stay hidden, even if "load" doesn't fire as expected
  setTimeout(revealApp, 3500);
  // Start as soon as the page is ready, not on "load": "load" also waits for the first-screen
  // posters (they download straight away), which held the logo back on the white screen.
  let settleStarted = false;
  const settleOnce = () => { if (!settleStarted) { settleStarted = true; settleSoon(); } };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", settleOnce);
  else settleOnce();
  window.addEventListener("pageshow", (e) => { if (e.persisted) settleSoon(); });

  // background helper (sw.js): always open the newest version of the app
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {});
  }

  start();
})();
