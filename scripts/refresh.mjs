import fs from "node:fs/promises";
import path from "node:path";

const DEFAULTS = {
  host: "127.0.0.1",
  port: 9222,
  clubId: "1089463",
  leagueId: "78",
  teamId: "1046",
  teamName: "Zebras X1",
  baseUrl: "https://cricclubs.com/LPCL",
  scorecardLimit: 0,
  scorecardWaitMs: 2300,
};

const args = parseArgs(process.argv.slice(2));
const config = {
  ...DEFAULTS,
  ...args,
};

config.clubId = String(config.clubId);
config.leagueId = String(config.leagueId);
config.teamId = String(config.teamId);
config.port = Number(config.port);
config.scorecardLimit = Number(config.scorecardLimit || 0);
config.scorecardWaitMs = Number(config.scorecardWaitMs || DEFAULTS.scorecardWaitMs);

const outDir = path.resolve("data");
const outFile = path.join(outDir, "cricclubs-data.json");

function parseArgs(rawArgs) {
  const parsed = {};
  for (const arg of rawArgs) {
    if (!arg.startsWith("--")) continue;
    const [key, value = "true"] = arg.slice(2).split("=");
    parsed[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  }
  return parsed;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanText(value) {
  return String(value ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameKey(value) {
  return cleanText(value)
    .replace(/[*(]\s*$/g, "")
    .replace(/[^\w ]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function toNumber(value, fallback = 0) {
  const cleaned = String(value ?? "").replace(/,/g, "").trim();
  if (!cleaned || cleaned === "-") return fallback;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : fallback;
}

function oversToBalls(value) {
  const text = String(value ?? "").trim();
  if (!text) return 0;
  const [overs, balls = "0"] = text.split(".");
  return toNumber(overs) * 6 + toNumber(balls);
}

function ballsToOvers(balls) {
  const whole = Math.floor(balls / 6);
  const rem = balls % 6;
  return `${whole}.${rem}`;
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

class CdpClient {
  constructor(webSocketUrl) {
    this.webSocketUrl = webSocketUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.webSocketUrl);
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message}: ${message.error.data || ""}`));
        else resolve(message);
      }
    };
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    await this.send("Page.enable");
    await this.send("Runtime.enable");
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  close() {
    this.ws?.close();
  }
}

async function getDebugTargets() {
  const response = await fetch(`http://${config.host}:${config.port}/json`);
  if (!response.ok) {
    throw new Error(`Chrome debug endpoint returned ${response.status}`);
  }
  return response.json();
}

async function connectToBrowser() {
  const targets = await getDebugTargets();
  const page =
    targets.find((target) => target.type === "page" && target.url?.includes("cricclubs.com")) ||
    targets.find((target) => target.type === "page");
  if (!page?.webSocketDebuggerUrl) {
    throw new Error(`No controllable Chrome page found on port ${config.port}.`);
  }
  const client = new CdpClient(page.webSocketDebuggerUrl);
  await client.connect();
  return client;
}

async function evaluateJson(client, fn, ...fnArgs) {
  const expression = `(async () => JSON.stringify(await (${fn.toString()})(...${JSON.stringify(fnArgs)})))()`;
  const response = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  const result = response.result?.result;
  if (result?.subtype === "error") {
    throw new Error(result.description || "Browser evaluation failed");
  }
  const value = result?.value;
  return value ? JSON.parse(value) : null;
}

async function navigate(client, url, options = {}) {
  const { waitMs = 2500, minTextLength = 250, timeoutMs = 25000 } = options;
  await client.send("Page.navigate", { url });
  const start = Date.now();
  let state = null;
  while (Date.now() - start < timeoutMs) {
    await delay(500);
    state = await evaluateJson(client, () => ({
      ready: document.readyState,
      title: document.title,
      url: location.href,
      textLength: document.body?.innerText?.length || 0,
      challenge: /just a moment/i.test(document.title),
    }));
    if (state.ready === "complete" && !state.challenge && state.textLength >= minTextLength) {
      break;
    }
  }
  await delay(waitMs);
  return state;
}

function pageExtractor() {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const rowsOf = (table) => [...table.rows].map((row) => [...row.cells].map((cell) => clean(cell.innerText)));
  const links = [...document.querySelectorAll("a")].map((anchor) => ({
    text: clean(anchor.innerText),
    href: anchor.href,
    onclick: anchor.getAttribute("onclick") || "",
  }));
  const tables = [...document.querySelectorAll("table")]
    .map((table, index) => ({
      index,
      id: table.id || "",
      className: table.className || "",
      rows: rowsOf(table),
      text: clean(table.innerText),
    }))
    .filter((table) => table.text);
  return {
    title: document.title,
    url: location.href,
    text: document.body?.innerText || "",
    links,
    tables,
  };
}

function rosterExtractor() {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const playerIdFrom = (href) => (href.match(/playerId=(\d+)/) || [])[1] || "";
  const teamIdFrom = (href) => (href.match(/teamId=(\d+)/) || [])[1] || "";
  const header = clean(document.querySelector(".team-text-in")?.innerText || document.querySelector("#viewTeamDiv")?.innerText || "");
  const titleLine = header.split(/\n/).map(clean).find(Boolean) || document.title;
  const players = [...document.querySelectorAll("#allPlayersDiv .team-player-all")]
    .map((card) => {
      const lines = card.innerText.split(/\n/).map(clean).filter(Boolean);
      const profile = card.querySelector("a[href*='viewPlayer.do']");
      const image = card.querySelector("img[src*='profilePics']");
      return {
        name: lines[0] || "",
        role: lines[1] || "",
        usacId: (lines.find((line) => /^USAC ID/i.test(line)) || "").replace(/^USAC ID:\s*/i, ""),
        playerId: playerIdFrom(profile?.href || ""),
        profileUrl: profile?.href || "",
        imageUrl: image?.src || "",
      };
    })
    .filter((player) => player.name && player.playerId);
  const teamLink = [...document.querySelectorAll("a[href*='viewTeam.do']")].find((a) => clean(a.innerText) === "Zebras X1");
  return {
    titleLine,
    header,
    teamId: teamIdFrom(teamLink?.href || location.href),
    players,
  };
}

function playerProfileExtractor() {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const rawText = document.body?.innerText || "";
  const lines = rawText.split(/\n/).map(clean).filter(Boolean);
  const playerId = (location.href.match(/playerId=(\d+)/) || [])[1] || "";
  const getValue = (label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const direct = lines.find((line) => new RegExp(`^${escaped}\\s*:`, "i").test(line));
    if (direct) return clean(direct.replace(new RegExp(`^${escaped}\\s*:\\s*`, "i"), ""));
    const index = lines.findIndex((line) => new RegExp(`^${escaped}\\s*$`, "i").test(line));
    if (index >= 0) return clean(lines[index + 1] || "");
    return "";
  };
  const titleName = clean(document.title.split(" - ")[0]);
  const name =
    clean(document.querySelector("h1,h2,h3,.playerName,.profile-name")?.innerText || "") ||
    titleName ||
    lines.find((line) => !/Lonestar|Home|Players|Matches|My Account|Logout/i.test(line)) ||
    "";
  const tables = [...document.querySelectorAll("table")]
    .map((table) => ({
      text: clean(table.innerText),
      rows: [...table.rows].map((row) => [...row.cells].map((cell) => clean(cell.innerText))),
    }))
    .filter((table) => table.text);
  return {
    playerId,
    name,
    url: location.href,
    ccPlayerId: getValue("CC Player ID") || playerId,
    clubNames: getValue("Club Names"),
    currentTeam: getValue("Current Team"),
    teams: getValue("Teams"),
    age: getValue("Age"),
    playingRole: getValue("Playing Role"),
    usacId: getValue("USAC ID"),
    battingStyle: getValue("Batting Style"),
    bowlingStyle: getValue("Bowling Style"),
    tables,
  };
}

function leagueTeamsExtractor() {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const teamIdFrom = (href) => (href.match(/teamId=(\d+)/) || [])[1] || "";
  const playerIdFrom = (href) => (href.match(/playerId=(\d+)/) || [])[1] || "";
  const items = [...document.querySelectorAll("#teams [id^='groupName'], #teams [id^='row']")];
  let group = "";
  const teams = [];
  for (const item of items) {
    if (/^groupName/i.test(item.id)) {
      group = clean(item.innerText);
      continue;
    }
    if (!/^row\d+/.test(item.id)) continue;
    const teamAnchor = [...item.querySelectorAll("a[href*='viewTeam.do']")].find((anchor) => anchor.href.includes("teamId="));
    if (!teamAnchor) continue;
    const playerAnchors = [...item.querySelectorAll("a[href*='viewPlayer.do']")];
    const groundAnchor = [...item.querySelectorAll("a[href*='viewGround.do']")][0];
    const count = (clean(teamAnchor.parentElement?.innerText || teamAnchor.innerText).match(/\((\d+)\)/) || [])[1] || "";
    teams.push({
      group,
      teamId: teamIdFrom(teamAnchor.href),
      name: clean(teamAnchor.innerText),
      playerCount: toNumberLocal(count),
      url: teamAnchor.href,
      captain: playerAnchors[0] ? { name: clean(playerAnchors[0].innerText), playerId: playerIdFrom(playerAnchors[0].href), url: playerAnchors[0].href } : null,
      viceCaptain: playerAnchors[1] ? { name: clean(playerAnchors[1].innerText), playerId: playerIdFrom(playerAnchors[1].href), url: playerAnchors[1].href } : null,
      homeGround: groundAnchor ? clean(groundAnchor.innerText) : "",
    });
  }
  function toNumberLocal(value) {
    const number = Number(String(value || "").replace(/,/g, ""));
    return Number.isFinite(number) ? number : 0;
  }
  return teams;
}

function recordsExtractor(kind) {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const idFrom = (href, key) => (href.match(new RegExp(`${key}=(\\d+)`)) || [])[1] || "";
  const wanted = kind === "batting" ? "Runs" : "Wkts";
  const tables = [...document.querySelectorAll("table")];
  let bestTable = null;
  for (const table of tables) {
    const first = [...(table.rows[0]?.cells || [])].map((cell) => clean(cell.innerText));
    if (first.includes("Player") && first.includes(wanted)) {
      bestTable = table;
      break;
    }
  }
  if (!bestTable) return [];
  const headers = [...bestTable.rows[0].cells].map((cell) => clean(cell.innerText));
  return [...bestTable.rows]
    .slice(1)
    .map((row) => {
      const cells = [...row.cells].map((cell) => clean(cell.innerText));
      const obj = {};
      headers.forEach((header, index) => {
        obj[header || `col${index}`] = cells[index] || "";
      });
      const playerAnchor = row.querySelector("a[href*='viewPlayer.do']");
      const teamAnchor = row.querySelector("a[href*='viewTeam.do']");
      obj.playerId = idFrom(playerAnchor?.href || "", "playerId");
      obj.playerUrl = playerAnchor?.href || "";
      obj.teamId = idFrom(teamAnchor?.href || "", "teamId");
      obj.teamUrl = teamAnchor?.href || "";
      return obj;
    })
    .filter((row) => row.Player || row.playerId);
}

function matchesExtractor() {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const idFrom = (href, key) => (href.match(new RegExp(`${key}=(\\d+)`)) || [])[1] || "";
  const out = [];
  for (const table of [...document.querySelectorAll("table")]) {
    const rows = [...table.rows];
    if (!rows.length) continue;
    const headers = [...rows[0].cells].map((cell) => clean(cell.innerText));
    const hasMatchHeaders = headers.includes("Date") && (headers.includes("Team One") || headers.includes("Team") || headers.includes("Team two"));
    if (!hasMatchHeaders) continue;
    for (const row of rows.slice(1)) {
      const cells = [...row.cells].map((cell) => clean(cell.innerText));
      if (!cells.some(Boolean)) continue;
      const item = {};
      headers.forEach((header, index) => {
        item[header || `col${index}`] = cells[index] || "";
      });
      const scorecard = row.querySelector("a[href*='viewScorecard.do']");
      const teams = [...row.querySelectorAll("a[href*='viewTeam.do']")].map((anchor) => ({
        name: clean(anchor.innerText),
        teamId: idFrom(anchor.href, "teamId"),
        url: anchor.href,
      }));
      item.matchId = idFrom(scorecard?.href || "", "matchId");
      item.scorecardUrl = scorecard?.href || "";
      item.teams = teams;
      out.push(item);
    }
  }
  const linkMatches = [...document.querySelectorAll("a[href*='viewScorecard.do']")].map((anchor) => ({
    matchId: idFrom(anchor.href, "matchId"),
    scorecardUrl: anchor.href,
    linkText: clean(anchor.innerText),
  }));
  return {
    tableMatches: out,
    scorecardLinks: linkMatches.filter((item) => item.matchId),
  };
}

function scorecardExtractor() {
  const clean = (value) => String(value ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const idFrom = (href, key) => (href.match(new RegExp(`${key}=(\\d+)`)) || [])[1] || "";
  const asNumber = (value) => {
    const number = Number(String(value ?? "").replace(/,/g, "").trim());
    return Number.isFinite(number) ? number : 0;
  };
  const rowsOf = (table) => [...table.rows].map((row) => ({
    element: row,
    cells: [...row.cells].map((cell) => clean(cell.innerText)),
  }));
  const parseBatting = (table) => {
    if (!table) return null;
    const rows = rowsOf(table);
    const header = rows[0]?.cells || [];
    const title = header[0] || "";
    const team = (title.match(/^(.+?)\s+innings/i) || [])[1] || "";
    const totalRow = rows.find((row) => /^total\b/i.test(row.cells[0] || ""));
    const extrasRow = rows.find((row) => /^extras\b/i.test(row.cells[0] || ""));
    const numericAfterLabel = (row) => {
      if (!row) return 0;
      const numeric = row.cells.slice(1).find((cell) => /^\d+$/.test(cell));
      return asNumber(numeric);
    };
    const batting = [];
    for (const [index, row] of rows.slice(1).entries()) {
      const link = row.element.querySelector("a[href*='viewPlayer.do']");
      let name = clean(link?.innerText || row.cells[0]);
      const dismissal = row.cells[1] || "";
      if (!link && dismissal) name = clean(name.replace(dismissal, ""));
      if (!name || /^extras\b/i.test(name) || /^total\b/i.test(name)) continue;
      batting.push({
        position: index + 1,
        name,
        playerId: idFrom(link?.href || "", "playerId"),
        playerUrl: link?.href || "",
        dismissal,
        runs: asNumber(row.cells[2]),
        balls: asNumber(row.cells[3]),
        fours: asNumber(row.cells[4]),
        sixes: asNumber(row.cells[5]),
        strikeRate: asNumber(row.cells[6]),
      });
    }
    return {
      title,
      team,
      targetText: (title.match(/\((.+)\)/) || [])[1] || "",
      batting,
      extras: extrasRow ? { text: extrasRow.cells[1] || "", runs: numericAfterLabel(extrasRow) } : null,
      total: totalRow ? { text: totalRow.cells[1] || totalRow.cells[0] || "", runs: numericAfterLabel(totalRow) } : null,
    };
  };
  const parseBowling = (table) => {
    if (!table) return [];
    const rows = rowsOf(table);
    return rows.slice(1).map((row) => {
      const offset = row.cells[0] ? 0 : 1;
      const link = row.element.querySelector("a[href*='viewPlayer.do']");
      const name = row.cells[offset] || "";
      if (!name) return null;
      return {
        name,
        playerId: idFrom(link?.href || "", "playerId"),
        playerUrl: link?.href || "",
        overs: row.cells[offset + 1] || "",
        maidens: asNumber(row.cells[offset + 2]),
        dots: asNumber(row.cells[offset + 3]),
        runs: asNumber(row.cells[offset + 4]),
        wickets: asNumber(row.cells[offset + 5]),
        economy: asNumber(row.cells[offset + 6]),
        extrasText: row.cells[offset + 7] || "",
      };
    }).filter(Boolean);
  };
  const parseDidNotBat = (table) => {
    if (!table) return [];
    return clean(table.innerText)
      .replace(/^Did not bat:\s*/i, "")
      .split(",")
      .map((name) => clean(name.replace(/\*/g, "")))
      .filter(Boolean);
  };
  const parseInnings = (selector, order) => {
    const container = document.querySelector(selector);
    if (!container) return null;
    const tables = [...container.querySelectorAll("table")].filter((table) => clean(table.innerText));
    const battingTable = tables.find((table) => {
      const first = [...(table.rows[0]?.cells || [])].map((cell) => clean(cell.innerText));
      return first.some((cell) => /innings/i.test(cell)) && first.includes("R") && first.includes("B");
    });
    const bowlingTable = tables.find((table) => {
      const first = [...(table.rows[0]?.cells || [])].map((cell) => clean(cell.innerText));
      return first[0] === "Bowling" && first.includes("O") && first.includes("W");
    });
    const dnbTable = tables.find((table) => /^Did not bat:/i.test(clean(table.innerText)));
    const batting = parseBatting(battingTable);
    return {
      order,
      battingTeam: batting?.team || clean(document.querySelector(`${selector.replace("#", "#ballByBallTeamTab")} a`)?.innerText || ""),
      batting,
      bowling: parseBowling(bowlingTable),
      didNotBat: parseDidNotBat(dnbTable),
    };
  };
  const rawMainText = document.querySelector("#mainDiv")?.innerText || document.body.innerText;
  const mainText = clean(rawMainText);
  const lines = rawMainText.split(/\n/).map(clean).filter(Boolean);
  const matchTypeDate = lines.find((line) => /\d{2}\/\d{2}\/\d{4}/.test(line)) || "";
  const date = (matchTypeDate.match(/\d{2}\/\d{2}\/\d{4}/) || [])[0] || "";
  const resultLine = lines.find((line) => /won by|abandoned|tied|no result|live/i.test(line)) || "";
  const team1 = clean(document.querySelector("#ballByBallTeamTab1")?.innerText || "");
  const team2 = clean(document.querySelector("#ballByBallTeamTab2")?.innerText || "");
  const innings = [parseInnings("#ballByBallTeam1", 1), parseInnings("#ballByBallTeam2", 2)].filter(Boolean);
  const matchId = idFrom(location.href, "matchId");
  return {
    matchId,
    title: document.title,
    url: location.href,
    series: lines[0] || "",
    matchTypeDate,
    date,
    result: resultLine,
    teams: [team1, team2].filter(Boolean),
    innings,
    rawHeader: mainText.slice(0, 1500),
  };
}

async function scrape() {
  await fs.mkdir(outDir, { recursive: true });
  const client = await connectToBrowser();
  try {
    const urls = {
      roster: `${config.baseUrl}/viewTeam.do?teamId=${config.teamId}&league=${config.leagueId}&clubId=${config.clubId}`,
      teamResults: `${config.baseUrl}/teamResults.do?teamId=${config.teamId}&clubId=${config.clubId}`,
      teamSchedule: `${config.baseUrl}/teamSchedule.do?teamId=${config.teamId}&clubId=${config.clubId}`,
      teamBatting: `${config.baseUrl}/teamBatting.do?teamId=${config.teamId}&clubId=${config.clubId}`,
      teamBowling: `${config.baseUrl}/teamBowling.do?teamId=${config.teamId}&clubId=${config.clubId}`,
      leagueOverview: `${config.baseUrl}/viewLeague.do?league=${config.leagueId}&clubId=${config.clubId}`,
      leagueTeams: `${config.baseUrl}/viewLeaguePageTeams.do?league=${config.leagueId}&clubId=${config.clubId}`,
      leagueResults: `${config.baseUrl}/viewLeagueResults.do?league=${config.leagueId}&clubId=${config.clubId}`,
      leagueSchedule: `${config.baseUrl}/viewLeagueSchedule.do?league=${config.leagueId}&clubId=${config.clubId}`,
      leaguePoints: `${config.baseUrl}/viewLeaguePointstable.do?league=${config.leagueId}&clubId=${config.clubId}`,
      leagueBatting: `${config.baseUrl}/viewLeagueBatting.do?league=${config.leagueId}&clubId=${config.clubId}`,
      leagueBowling: `${config.baseUrl}/viewLeagueBowling.do?league=${config.leagueId}&clubId=${config.clubId}`,
    };

    console.log("Reading roster...");
    await navigate(client, urls.roster, { waitMs: 1800, minTextLength: 800 });
    const roster = await evaluateJson(client, rosterExtractor);

    console.log(`Reading ${roster.players.length} roster player profiles...`);
    roster.profiles = await readPlayerProfiles(client, roster.players);

    console.log("Reading team results and schedule...");
    const teamResults = await readMatchPage(client, urls.teamResults);
    const teamSchedule = await readMatchPage(client, urls.teamSchedule);

    console.log("Reading team batting and bowling tables...");
    const teamBatting = await readRecordsPage(client, urls.teamBatting, "batting");
    const teamBowling = await readRecordsPage(client, urls.teamBowling, "bowling");

    console.log("Reading league teams, results, schedule, and records...");
    await navigate(client, urls.leagueOverview, { waitMs: 1800, minTextLength: 1000 });
    const leagueOverview = await evaluateJson(client, pageExtractor);

    await navigate(client, urls.leagueTeams, { waitMs: 1800, minTextLength: 1000 });
    const leagueTeams = await evaluateJson(client, leagueTeamsExtractor);

    const leagueResults = await readMatchPage(client, urls.leagueResults);
    const leagueSchedule = await readMatchPage(client, urls.leagueSchedule);
    await navigate(client, urls.leaguePoints, { waitMs: 1800, minTextLength: 700 });
    const leaguePoints = await evaluateJson(client, pageExtractor);

    const leagueBatting = await readRecordsPage(client, urls.leagueBatting, "batting");
    const leagueBowling = await readRecordsPage(client, urls.leagueBowling, "bowling");

    let scorecardLinks = uniqueBy(
      [
        ...leagueResults.matches.scorecardLinks,
        ...teamResults.matches.scorecardLinks,
      ],
      (item) => item.matchId,
    );
    if (config.scorecardLimit > 0) {
      scorecardLinks = scorecardLinks.slice(0, config.scorecardLimit);
    }

    const scorecards = [];
    console.log(`Reading ${scorecardLinks.length} scorecards...`);
    for (const [index, link] of scorecardLinks.entries()) {
      const label = `${index + 1}/${scorecardLinks.length}`;
      process.stdout.write(`  ${label} match ${link.matchId}\r`);
      try {
        await navigate(client, link.scorecardUrl, {
          waitMs: config.scorecardWaitMs,
          minTextLength: 900,
          timeoutMs: 30000,
        });
        const scorecard = await evaluateJson(client, scorecardExtractor);
        if (scorecard?.matchId) scorecards.push(scorecard);
      } catch (error) {
        console.warn(`\n  Could not read scorecard ${link.matchId}: ${error.message}`);
      }
    }
    process.stdout.write("\n");

    const data = {
      fetchedAt: new Date().toISOString(),
      config: {
        clubId: config.clubId,
        leagueId: config.leagueId,
        teamId: config.teamId,
        teamName: config.teamName,
        baseUrl: config.baseUrl,
      },
      urls,
      roster,
      team: {
        results: teamResults,
        schedule: teamSchedule,
        batting: teamBatting.records,
        bowling: teamBowling.records,
      },
      league: {
        overview: {
          title: leagueOverview.title,
          url: leagueOverview.url,
          text: leagueOverview.text,
        },
        teams: leagueTeams,
        results: leagueResults,
        schedule: leagueSchedule,
        points: {
          title: leaguePoints.title,
          url: leaguePoints.url,
          tables: leaguePoints.tables,
        },
        batting: leagueBatting.records,
        bowling: leagueBowling.records,
      },
      scorecards,
    };
    data.analysis = buildAnalysis(data);
    await fs.writeFile(outFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    console.log(`Wrote ${outFile}`);
    printSummary(data);
  } finally {
    client.close();
  }
}

async function readMatchPage(client, url) {
  await navigate(client, url, { waitMs: 2000, minTextLength: 700 });
  const page = await evaluateJson(client, pageExtractor);
  const matches = await evaluateJson(client, matchesExtractor);
  return {
    title: page.title,
    url: page.url,
    text: page.text,
    tables: page.tables,
    matches,
  };
}

async function readRecordsPage(client, url, kind) {
  await navigate(client, url, { waitMs: 2000, minTextLength: 700 });
  const page = await evaluateJson(client, pageExtractor);
  const records = await evaluateJson(client, recordsExtractor, kind);
  return {
    title: page.title,
    url: page.url,
    records,
    tables: page.tables,
  };
}

async function readPlayerProfiles(client, players) {
  const profiles = [];
  for (const [index, player] of players.entries()) {
    if (!player.profileUrl) continue;
    process.stdout.write(`  profile ${index + 1}/${players.length} ${player.name}\r`);
    try {
      await navigate(client, player.profileUrl, { waitMs: 1100, minTextLength: 800, timeoutMs: 25000 });
      profiles.push(await evaluateJson(client, playerProfileExtractor));
    } catch (error) {
      console.warn(`\n  Could not read profile ${player.name}: ${error.message}`);
    }
  }
  process.stdout.write("\n");
  return profiles;
}

function buildAnalysis(data) {
  const teamName = data.config.teamName;
  const roster = data.roster.players || [];
  const rosterByKey = new Map(roster.map((player) => [nameKey(player.name), player]));
  const teamBatting = mapRecordsByPlayer(data.team.batting);
  const teamBowling = mapRecordsByPlayer(data.team.bowling);
  const aggregates = buildPlayerAggregates(data, rosterByKey, teamBatting, teamBowling);
  const teamStats = buildTeamStats(data);
  const battingRecommendations = buildBattingRecommendations(roster, aggregates);
  const bowlingRecommendations = buildBowlingRecommendations(roster, aggregates);
  const upcoming = buildUpcomingInsights(data, teamStats);
  const zebrasStats = teamStats.get(nameKey(teamName)) || {};
  const groupTeams = data.league.teams.filter((team) => team.group === (data.league.teams.find((team) => team.teamId === data.config.teamId)?.group || ""));

  return {
    summary: {
      teamName,
      leagueName: "2026 STP20 (Bawarchi) - DivC",
      group: data.league.teams.find((team) => team.teamId === data.config.teamId)?.group || "",
      rosterCount: roster.length,
      divisionTeams: data.league.teams.length,
      groupTeams: groupTeams.length,
      scorecardsRead: data.scorecards.length,
      teamMatchesRead: data.scorecards.filter((match) => match.teams.some((team) => nameKey(team) === nameKey(teamName))).length,
      record: zebrasStats.record || "",
      divisionFirstInningsPar: Math.round(avg([...teamStats.values()].flatMap((team) => team.firstInningsScores || [])) || 0),
    },
    players: [...aggregates.values()].sort((a, b) => cleanText(a.name).localeCompare(cleanText(b.name))),
    battingRecommendations,
    bowlingRecommendations,
    upcoming,
    teamStats: [...teamStats.values()].sort((a, b) => cleanText(a.name).localeCompare(cleanText(b.name))),
  };
}

function mapRecordsByPlayer(records) {
  const map = new Map();
  for (const record of records || []) {
    const key = nameKey(record.Player || record.player || "");
    if (key) map.set(key, record);
  }
  return map;
}

function buildPlayerAggregates(data, rosterByKey, teamBatting, teamBowling) {
  const teamKey = nameKey(data.config.teamName);
  const profilesById = new Map((data.roster.profiles || []).map((profile) => [String(profile.playerId), profile]));
  const map = new Map();
  for (const player of data.roster.players || []) {
    const profile = profilesById.get(String(player.playerId)) || {};
    map.set(nameKey(player.name), {
      name: cleanText(player.name),
      role: cleanText(profile.playingRole || player.role),
      playerId: player.playerId,
      profile: {
        age: cleanText(profile.age),
        battingStyle: cleanText(profile.battingStyle),
        bowlingStyle: cleanText(profile.bowlingStyle),
        currentTeam: cleanText(profile.currentTeam),
        teams: cleanText(profile.teams),
        clubNames: cleanText(profile.clubNames),
      },
      batting: {
        innings: 0,
        outs: 0,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        positions: [],
        recent: [],
      },
      bowling: {
        innings: 0,
        balls: 0,
        runs: 0,
        wickets: 0,
        dots: 0,
        maidens: 0,
        recent: [],
      },
      source: {
        teamBatting: teamBatting.get(nameKey(player.name)) || null,
        teamBowling: teamBowling.get(nameKey(player.name)) || null,
      },
    });
  }

  for (const match of data.scorecards || []) {
    const matchDate = parseDate(match.date);
    for (const innings of match.innings || []) {
      const battingTeamIsMine = nameKey(innings.battingTeam) === teamKey;
      if (battingTeamIsMine) {
        for (const bat of innings.batting?.batting || []) {
          const key = findPlayerKey(map, bat.name, bat.playerId);
          if (!key) continue;
          const agg = map.get(key);
          const out = !/not out|retired not out/i.test(bat.dismissal || "");
          agg.batting.innings += 1;
          agg.batting.outs += out ? 1 : 0;
          agg.batting.runs += bat.runs;
          agg.batting.balls += bat.balls;
          agg.batting.fours += bat.fours;
          agg.batting.sixes += bat.sixes;
          agg.batting.positions.push(bat.position);
          agg.batting.recent.push({ matchId: match.matchId, date: matchDate, runs: bat.runs, balls: bat.balls, position: bat.position, out });
        }
      } else {
        for (const bowl of innings.bowling || []) {
          const key = findPlayerKey(map, bowl.name, bowl.playerId);
          if (!key) continue;
          const agg = map.get(key);
          const balls = oversToBalls(bowl.overs);
          agg.bowling.innings += 1;
          agg.bowling.balls += balls;
          agg.bowling.runs += bowl.runs;
          agg.bowling.wickets += bowl.wickets;
          agg.bowling.dots += bowl.dots;
          agg.bowling.maidens += bowl.maidens;
          agg.bowling.recent.push({ matchId: match.matchId, date: matchDate, balls, runs: bowl.runs, wickets: bowl.wickets, dots: bowl.dots });
        }
      }
    }
  }

  for (const agg of map.values()) {
    hydrateFromTeamStats(agg);
  }
  return map;
}

function findPlayerKey(map, name, playerId) {
  const direct = nameKey(name);
  if (map.has(direct)) return direct;
  if (playerId) {
    for (const [key, player] of map.entries()) {
      if (String(player.playerId) === String(playerId)) return key;
    }
  }
  for (const key of map.keys()) {
    if (direct && (key.includes(direct) || direct.includes(key))) return key;
  }
  return "";
}

function hydrateFromTeamStats(agg) {
  const bat = agg.source.teamBatting || {};
  const bowl = agg.source.teamBowling || {};
  agg.batting.statInnings = toNumber(bat.Inns);
  agg.batting.statRuns = toNumber(bat.Runs);
  agg.batting.statBalls = toNumber(bat.Balls);
  agg.batting.statAverage = toNumber(bat.Ave);
  agg.batting.statStrikeRate = toNumber(bat.SR);
  agg.batting.statHighScore = cleanText(bat.HS);
  agg.bowling.statInnings = toNumber(bowl.Inns);
  agg.bowling.statOvers = cleanText(bowl.Overs);
  agg.bowling.statBalls = oversToBalls(bowl.Overs);
  agg.bowling.statRuns = toNumber(bowl.Runs);
  agg.bowling.statWickets = toNumber(bowl.Wkts);
  agg.bowling.statEconomy = toNumber(bowl.Econ);
  agg.bowling.statAverage = toNumber(bowl.Ave);
  agg.bowling.statStrikeRate = toNumber(bowl.SR);
  agg.bowling.statDots = toNumber(bowl.Dots);
  agg.bowling.statWides = toNumber(bowl.Wides);

  const runs = agg.batting.runs || agg.batting.statRuns;
  const balls = agg.batting.balls || agg.batting.statBalls;
  const outs = agg.batting.outs || Math.max(0, agg.batting.statInnings - countNotOutsFromAverage(runs, agg.batting.statAverage));
  agg.batting.avg = outs > 0 ? runs / outs : runs;
  agg.batting.sr = balls > 0 ? (runs / balls) * 100 : agg.batting.statStrikeRate;
  agg.batting.rpi = (agg.batting.innings || agg.batting.statInnings) > 0 ? runs / (agg.batting.innings || agg.batting.statInnings) : 0;
  agg.batting.boundaryRate = balls > 0 ? ((agg.batting.fours * 4 + agg.batting.sixes * 6) / balls) * 100 : 0;
  agg.batting.avgPosition = agg.batting.positions.length ? avg(agg.batting.positions) : 7;
  agg.batting.recentRuns = sum(agg.batting.recent.slice(-3).map((item) => item.runs));

  const bowlingBalls = agg.bowling.balls || agg.bowling.statBalls;
  const bowlingRuns = agg.bowling.runs || agg.bowling.statRuns;
  const wickets = agg.bowling.wickets || agg.bowling.statWickets;
  const dots = agg.bowling.dots || agg.bowling.statDots;
  agg.bowling.economy = bowlingBalls > 0 ? (bowlingRuns / bowlingBalls) * 6 : agg.bowling.statEconomy;
  agg.bowling.wicketsPerOver = bowlingBalls > 0 ? wickets / (bowlingBalls / 6) : 0;
  agg.bowling.dotPct = bowlingBalls > 0 ? dots / bowlingBalls : 0;
  agg.bowling.widesPerOver = bowlingBalls > 0 ? agg.bowling.statWides / (bowlingBalls / 6) : 0;
  agg.bowling.overs = ballsToOvers(bowlingBalls);
}

function countNotOutsFromAverage(runs, average) {
  if (!average || !runs) return 0;
  return Math.max(0, Math.round(runs / average));
}

function buildBattingRecommendations(roster, aggregates) {
  const players = roster.map((player) => aggregates.get(nameKey(player.name))).filter(Boolean);
  const metrics = {
    runs: players.map((p) => p.batting.statRuns || p.batting.runs),
    avg: players.map((p) => p.batting.avg),
    sr: players.map((p) => p.batting.sr),
    recent: players.map((p) => p.batting.recentRuns),
    innings: players.map((p) => p.batting.statInnings || p.batting.innings),
    boundary: players.map((p) => p.batting.boundaryRate),
    bowlingBalls: players.map((p) => p.bowling.statBalls || p.bowling.balls),
    bowlingWickets: players.map((p) => p.bowling.statWickets || p.bowling.wickets),
    bowlingDots: players.map((p) => p.bowling.dotPct),
    bowlingEconomy: players.map((p) => p.bowling.economy).filter(Boolean),
  };
  const positions = Array.from({ length: 11 }, (_, index) => index + 1);
  const scored = positions.map((position) =>
    players
      .map((player, playerIndex) => ({
        player,
        playerIndex,
        score: scoreBattingPosition(player, position, metrics),
      }))
      .sort((a, b) => b.score - a.score),
  );
  const primaryIndexes = selectUniqueBattingXI(scored, players.length);
  const primarySet = new Set(primaryIndexes);
  const usedBenchAlternates = new Set();

  return positions.map((position, index) => {
    const primaryIndex = primaryIndexes[index];
    const primary = makeBattingOption(players[primaryIndex], position, scored[index].find((item) => item.playerIndex === primaryIndex)?.score || 0, "Primary XI");
    const alternate = chooseBattingAlternate(scored[index], primaryIndex, primarySet, usedBenchAlternates, position);
    return {
      position,
      role: battingPositionRole(position),
      options: [primary, alternate].filter(Boolean),
    };
  });
}

function selectUniqueBattingXI(scoredByPosition, playerCount) {
  let states = new Map([[0, { score: 0, picks: [] }]]);
  for (const positionScores of scoredByPosition) {
    const next = new Map();
    for (const [mask, state] of states.entries()) {
      for (const option of positionScores) {
        const bit = 1 << option.playerIndex;
        if (mask & bit) continue;
        const newMask = mask | bit;
        const newScore = state.score + option.score;
        const existing = next.get(newMask);
        if (!existing || newScore > existing.score) {
          next.set(newMask, { score: newScore, picks: [...state.picks, option.playerIndex] });
        }
      }
    }
    states = next;
  }
  let best = null;
  for (const state of states.values()) {
    if (!best || state.score > best.score) best = state;
  }
  return best?.picks || Array.from({ length: Math.min(11, playerCount) }, (_, index) => index);
}

function chooseBattingAlternate(positionScores, primaryIndex, primarySet, usedBenchAlternates, position) {
  const preferred =
    positionScores.find((item) => item.playerIndex !== primaryIndex && !primarySet.has(item.playerIndex) && !usedBenchAlternates.has(item.playerIndex)) ||
    positionScores.find((item) => item.playerIndex !== primaryIndex && !usedBenchAlternates.has(item.playerIndex)) ||
    positionScores.find((item) => item.playerIndex !== primaryIndex && !primarySet.has(item.playerIndex)) ||
    positionScores.find((item) => item.playerIndex !== primaryIndex);
  if (!preferred) return null;
  usedBenchAlternates.add(preferred.playerIndex);
  return makeBattingOption(preferred.player, position, preferred.score, primarySet.has(preferred.playerIndex) ? "Swap alternate" : "Bench alternate");
}

function makeBattingOption(player, position, score, selection) {
  return {
    name: player.name,
    role: player.role,
    playerId: player.playerId,
    selection,
    score: Math.round(score),
    reason: battingReason(player, position, selection),
    stats: {
      innings: player.batting.statInnings || player.batting.innings,
      runs: player.batting.statRuns || player.batting.runs,
      average: round(player.batting.avg, 1),
      strikeRate: round(player.batting.sr, 1),
      avgPosition: round(player.batting.avgPosition, 1),
      recentRuns: player.batting.recentRuns,
      wickets: player.bowling.statWickets || player.bowling.wickets,
      economy: round(player.bowling.economy, 2),
    },
  };
}

function scoreBattingPosition(player, position, metrics) {
  const innings = player.batting.statInnings || player.batting.innings;
  const role = nameKey(player.role);
  const runs = player.batting.statRuns || player.batting.runs;
  const avgScore = scale(player.batting.avg, metrics.avg);
  const srScore = scale(player.batting.sr, metrics.sr);
  const runScore = scale(runs, metrics.runs);
  const recentScore = scale(player.batting.recentRuns, metrics.recent);
  const experience = scale(innings, metrics.innings);
  const boundary = scale(player.batting.boundaryRate, metrics.boundary);
  const posExperience = player.batting.positions.filter((pos) => Math.abs(pos - position) <= 1).length;
  const posScore = Math.min(1, posExperience / 3);
  const topOrderFit = 1 - Math.min(1, Math.abs((player.batting.avgPosition || 7) - position) / 6);
  const bowlingFit = scoreBowlingValueForBattingOrder(player, metrics);
  const allRounderBoost = /all rounder|wicket keeper|batter/.test(role) ? 0.05 : 0;
  let score = 0;
  if (position <= 2) {
    score = 0.25 * avgScore + 0.22 * srScore + 0.18 * experience + 0.16 * runScore + 0.12 * topOrderFit + 0.05 * recentScore + 0.02 * bowlingFit;
  } else if (position <= 5) {
    score = 0.26 * avgScore + 0.23 * runScore + 0.17 * srScore + 0.11 * recentScore + 0.09 * experience + 0.08 * posScore + 0.06 * bowlingFit;
  } else if (position <= 8) {
    score = 0.22 * srScore + 0.15 * boundary + 0.16 * avgScore + 0.12 * recentScore + 0.09 * experience + 0.08 * posScore + 0.18 * bowlingFit;
  } else {
    score = 0.16 * srScore + 0.10 * boundary + 0.10 * recentScore + 0.10 * experience + 0.12 * avgScore + 0.42 * bowlingFit;
  }
  if (innings === 0 && runs === 0) score *= 0.45;
  return Math.max(0, Math.min(100, score * 100 + allRounderBoost * 100));
}

function scoreBowlingValueForBattingOrder(player, metrics) {
  const balls = player.bowling.statBalls || player.bowling.balls;
  const wickets = player.bowling.statWickets || player.bowling.wickets;
  if (!balls && !wickets) return 0;
  const economyScore = player.bowling.economy ? 1 - scale(player.bowling.economy, metrics.bowlingEconomy) : 0;
  return (
    0.30 * scale(wickets, metrics.bowlingWickets) +
    0.25 * scale(balls, metrics.bowlingBalls) +
    0.25 * scale(player.bowling.dotPct, metrics.bowlingDots) +
    0.20 * economyScore
  );
}

function battingPositionRole(position) {
  if (position <= 2) return "Opener";
  if (position === 3) return "Anchor / accelerator";
  if (position <= 5) return "Middle order";
  if (position <= 7) return "Finisher";
  return "Lower order insurance";
}

function battingReason(player, position, selection = "") {
  const runs = player.batting.statRuns || player.batting.runs;
  const avgText = round(player.batting.avg, 1);
  const srText = round(player.batting.sr, 1);
  const recent = player.batting.recentRuns;
  const wickets = player.bowling.statWickets || player.bowling.wickets;
  const prefix = selection ? `${selection}. ` : "";
  if (position <= 2) return `${prefix}Top-order fit with ${runs} runs, ${avgText} avg, ${srText} SR.`;
  if (position <= 5) return `${prefix}Best balance of runs (${runs}), recent form (${recent}), and scoring rate.`;
  if (position <= 8) return `${prefix}Late-order fit: ${srText} SR, ${recent} recent runs, ${wickets} wickets available.`;
  return `${prefix}Lower-order slot balances batting depth with bowling cover (${wickets} wickets).`;
}

function buildBowlingRecommendations(roster, aggregates) {
  const players = roster.map((player) => aggregates.get(nameKey(player.name))).filter(Boolean);
  const bowlers = players.filter((player) => (player.bowling.statInnings || player.bowling.innings) > 0);
  const metrics = {
    economy: bowlers.map((p) => p.bowling.economy).filter(Boolean),
    wicketsPerOver: bowlers.map((p) => p.bowling.wicketsPerOver),
    dotPct: bowlers.map((p) => p.bowling.dotPct),
    overs: bowlers.map((p) => p.bowling.statBalls || p.bowling.balls),
    widesPerOver: bowlers.map((p) => p.bowling.widesPerOver),
  };
  const roles = [
    { id: "new_ball_control", label: "New-ball control", profile: "powerplay dots and low extras" },
    { id: "new_ball_strike", label: "New-ball strike", profile: "powerplay wicket option" },
    { id: "first_change", label: "First change", profile: "overs 4-7 stabilizer" },
    { id: "middle_attacker", label: "Middle overs attacker", profile: "wicket-taking option" },
    { id: "death_control", label: "Death overs control", profile: "final overs control" },
    { id: "support_option", label: "Support bowler / matchup", profile: "sixth option if conditions suit" },
  ];
  const scored = roles.map((role) =>
    bowlers
      .map((player, playerIndex) => ({
        player,
        playerIndex,
        score: scoreBowlingRole(player, role.id, metrics),
      }))
      .sort((a, b) => b.score - a.score),
  );
  const primaryIndexes = selectUniqueBowlingUnit(scored, roles);
  const primarySet = new Set(primaryIndexes);
  const alternateCounts = new Map();
  return roles.map((role, index) => {
    const primaryIndex = primaryIndexes[index];
    const primaryScore = scored[index].find((item) => item.playerIndex === primaryIndex)?.score || 0;
    const primary = makeBowlingOption(bowlers[primaryIndex], role.id, primaryScore, "Primary unit");
    const alternate = chooseBowlingAlternate(scored[index], primaryIndex, primarySet, alternateCounts, role.id);
    return {
      ...role,
      dataNote: "Role is inferred from aggregate scorecards; CricClubs scorecards here do not provide true phase splits.",
      options: [primary, alternate].filter(Boolean),
    };
  });
}

function selectUniqueBowlingUnit(scoredByRole, roles) {
  const priority = [
    "death_control",
    "new_ball_strike",
    "new_ball_control",
    "first_change",
    "middle_attacker",
    "support_option",
  ];
  const picks = new Array(roles.length).fill(null);
  const used = new Set();
  for (const roleId of priority) {
    const roleIndex = roles.findIndex((role) => role.id === roleId);
    if (roleIndex < 0) continue;
    const pick = scoredByRole[roleIndex].find((item) => !used.has(item.playerIndex)) || scoredByRole[roleIndex][0];
    if (!pick) continue;
    picks[roleIndex] = pick.playerIndex;
    used.add(pick.playerIndex);
  }
  for (const [roleIndex, roleScores] of scoredByRole.entries()) {
    if (picks[roleIndex] !== null) continue;
    const pick = roleScores.find((item) => !used.has(item.playerIndex)) || roleScores[0];
    if (!pick) continue;
    picks[roleIndex] = pick.playerIndex;
    used.add(pick.playerIndex);
  }
  return picks;
}

function chooseBowlingAlternate(roleScores, primaryIndex, primarySet, alternateCounts, roleId) {
  const maxAlternateUses = 2;
  const preferred =
    roleScores.find((item) => item.playerIndex !== primaryIndex && (alternateCounts.get(item.playerIndex) || 0) < maxAlternateUses) ||
    roleScores.find((item) => item.playerIndex !== primaryIndex);
  if (!preferred) return null;
  alternateCounts.set(preferred.playerIndex, (alternateCounts.get(preferred.playerIndex) || 0) + 1);
  return makeBowlingOption(preferred.player, roleId, preferred.score, primarySet.has(preferred.playerIndex) ? "Swap alternate" : "Role alternate");
}

function makeBowlingOption(player, roleId, score, selection) {
  return {
    name: player.name,
    role: player.role,
    playerId: player.playerId,
    selection,
    score: Math.round(score),
    reason: bowlingReason(player, roleId, selection),
    stats: {
      style: player.profile?.bowlingStyle || "",
      overs: player.bowling.statOvers || player.bowling.overs,
      wickets: player.bowling.statWickets || player.bowling.wickets,
      economy: round(player.bowling.economy, 2),
      dotPct: round(player.bowling.dotPct * 100, 1),
      wides: player.bowling.statWides || 0,
    },
  };
}

function scoreBowlingRole(player, role, metrics) {
  const balls = player.bowling.statBalls || player.bowling.balls;
  const rawWickets = player.bowling.statWickets || player.bowling.wickets;
  const econ = 1 - scale(player.bowling.economy, metrics.economy);
  const wickets = scale(player.bowling.wicketsPerOver, metrics.wicketsPerOver);
  const dots = scale(player.bowling.dotPct, metrics.dotPct);
  const workload = scale(balls, metrics.overs);
  const control = 1 - scale(player.bowling.widesPerOver, metrics.widesPerOver);
  const style = bowlingStyleFit(player, role);
  const reliability = Math.min(1, balls / 72);
  const widesPerOver = player.bowling.widesPerOver || 0;
  let score = 0;
  if (role === "new_ball_control") score = 0.26 * econ + 0.22 * dots + 0.20 * control + 0.14 * workload + 0.10 * style + 0.08 * wickets;
  else if (role === "new_ball_strike") score = 0.32 * wickets + 0.18 * style + 0.15 * workload + 0.14 * control + 0.11 * dots + 0.10 * econ;
  else if (role === "first_change") score = 0.24 * econ + 0.20 * wickets + 0.18 * dots + 0.16 * control + 0.12 * workload + 0.10 * style;
  else if (role === "middle_attacker") score = 0.34 * wickets + 0.18 * workload + 0.16 * dots + 0.13 * econ + 0.10 * style + 0.09 * control;
  else if (role === "death_control") score = 0.34 * control + 0.23 * econ + 0.16 * dots + 0.12 * workload + 0.10 * wickets + 0.05 * style;
  else score = 0.30 * wickets + 0.24 * workload + 0.16 * econ + 0.14 * dots + 0.10 * style + 0.06 * control;
  score *= 0.72 + 0.28 * reliability;
  if (rawWickets === 0 && balls < 72) score *= 0.82;
  if (role === "death_control" && balls < 72) score *= 0.55;
  if (["new_ball_control", "first_change", "death_control"].includes(role)) {
    score *= Math.max(0.52, 1 - widesPerOver * 0.45);
  } else {
    score *= Math.max(0.72, 1 - widesPerOver * 0.25);
  }
  return Math.max(0, Math.min(100, score * 100));
}

function bowlingStyleFit(player, role) {
  const style = nameKey(player.profile?.bowlingStyle || "");
  const isPace = /fast|medium/.test(style);
  const isFast = /fast/.test(style);
  const isSpin = /spin|off|leg/.test(style);
  const leftArm = /left arm/.test(style);
  if (role === "new_ball_control") return isPace ? 1 : isSpin ? 0.45 : 0.55;
  if (role === "new_ball_strike") return isFast ? 1 : leftArm ? 0.9 : isPace ? 0.8 : isSpin ? 0.35 : 0.55;
  if (role === "first_change") return isPace || isSpin ? 0.8 : 0.55;
  if (role === "middle_attacker") return isSpin ? 0.9 : isFast ? 0.85 : isPace ? 0.7 : 0.55;
  if (role === "death_control") return isPace ? 0.9 : isFast ? 1 : isSpin ? 0.5 : 0.55;
  return isPace || isSpin ? 0.75 : 0.55;
}

function bowlingReason(player, role, selection = "") {
  const econ = round(player.bowling.economy, 2);
  const wickets = player.bowling.statWickets || player.bowling.wickets;
  const dots = round(player.bowling.dotPct * 100, 1);
  const wides = player.bowling.statWides || 0;
  const style = player.profile?.bowlingStyle || "style not listed";
  const prefix = selection ? `${selection}. ` : "";
  if (role === "new_ball_control") return `${prefix}${style}; ${econ} economy, ${dots}% dots, ${wides} wides.`;
  if (role === "new_ball_strike") return `${prefix}${style}; ${wickets} wickets with ${econ} economy.`;
  if (role === "death_control") return `${prefix}${style}; control profile from ${player.bowling.statOvers || player.bowling.overs} overs, ${wides} wides.`;
  return `${prefix}${style}; ${wickets} wickets, ${econ} economy, ${dots}% dots.`;
}

function buildTeamStats(data) {
  const map = new Map();
  const ensure = (team) => {
    const displayName = cleanText(team);
    if (!displayName) return null;
    const key = nameKey(displayName);
    if (!map.has(key)) {
      map.set(key, {
        name: displayName,
        matches: 0,
        wins: 0,
        losses: 0,
        noResults: 0,
        firstInningsScores: [],
        chaseScores: [],
        successfulChases: 0,
        failedChases: 0,
        totalsFor: [],
        totalsAgainst: [],
        wicketsTaken: 0,
        wicketsLost: 0,
        topBatters: new Map(),
        topBowlers: new Map(),
      });
    }
    return map.get(key);
  };

  for (const match of data.scorecards || []) {
    const teams = (match.teams || []).filter((team) => cleanText(team));
    for (const team of teams) {
      const stats = ensure(team);
      if (stats) stats.matches += 1;
    }
    const winner = parseWinner(match.result);
    for (const team of teams) {
      const stats = ensure(team);
      if (!stats) continue;
      if (!winner) stats.noResults += 1;
      else if (nameKey(winner) === nameKey(team)) stats.wins += 1;
      else stats.losses += 1;
    }
    for (const innings of match.innings || []) {
      const battingTeam = innings.battingTeam;
      if (!cleanText(battingTeam)) continue;
      const total = innings.batting?.total?.runs || sum((innings.batting?.batting || []).map((bat) => bat.runs)) + (innings.batting?.extras?.runs || 0);
      const wickets = parseWickets(innings.batting?.total?.text);
      const battingStats = ensure(battingTeam);
      if (!battingStats) continue;
      battingStats.totalsFor.push(total);
      battingStats.wicketsLost += wickets;
      if (innings.order === 1) battingStats.firstInningsScores.push(total);
      if (innings.order === 2) {
        battingStats.chaseScores.push(total);
        if (winner && nameKey(winner) === nameKey(battingTeam)) battingStats.successfulChases += 1;
        else battingStats.failedChases += 1;
      }
      for (const bat of innings.batting?.batting || []) {
        const key = nameKey(bat.name);
        const existing = battingStats.topBatters.get(key) || { name: cleanText(bat.name), runs: 0, balls: 0, innings: 0 };
        existing.runs += bat.runs;
        existing.balls += bat.balls;
        existing.innings += 1;
        battingStats.topBatters.set(key, existing);
      }
      const bowlingTeam = (match.teams || []).find((team) => nameKey(team) !== nameKey(battingTeam));
      if (bowlingTeam) {
        const bowlingStats = ensure(bowlingTeam);
        if (!bowlingStats) continue;
        bowlingStats.totalsAgainst.push(total);
        bowlingStats.wicketsTaken += wickets;
        for (const bowl of innings.bowling || []) {
          const key = nameKey(bowl.name);
          const existing = bowlingStats.topBowlers.get(key) || { name: cleanText(bowl.name), wickets: 0, runs: 0, balls: 0 };
          existing.wickets += bowl.wickets;
          existing.runs += bowl.runs;
          existing.balls += oversToBalls(bowl.overs);
          bowlingStats.topBowlers.set(key, existing);
        }
      }
    }
  }

  for (const stats of map.values()) {
    stats.record = `${stats.wins}-${stats.losses}${stats.noResults ? `-${stats.noResults}` : ""}`;
    stats.avgFor = round(avg(stats.totalsFor), 1);
    stats.avgAgainst = round(avg(stats.totalsAgainst), 1);
    stats.avgFirstInnings = round(avg(stats.firstInningsScores), 1);
    stats.avgChase = round(avg(stats.chaseScores), 1);
    stats.chaseWinRate = stats.successfulChases + stats.failedChases ? round((stats.successfulChases / (stats.successfulChases + stats.failedChases)) * 100, 1) : 0;
    stats.topBatters = [...stats.topBatters.values()].sort((a, b) => b.runs - a.runs).slice(0, 5);
    stats.topBowlers = [...stats.topBowlers.values()].sort((a, b) => b.wickets - a.wickets).slice(0, 5);
  }
  return map;
}

function buildUpcomingInsights(data, teamStats) {
  const myTeamKey = nameKey(data.config.teamName);
  const now = new Date("2026-06-21T00:00:00-04:00");
  const scheduleItems = data.team.schedule.matches.tableMatches
    .map(normalizeScheduleMatch)
    .filter((match) => match.date && match.teams.some((team) => nameKey(team.name) === myTeamKey))
    .filter((match) => parseDate(match.date) >= now)
    .slice(0, 6);
  const divisionPar = Math.round(avg([...teamStats.values()].flatMap((team) => team.firstInningsScores || [])) || 135);
  const zebras = teamStats.get(myTeamKey) || {};
  return scheduleItems.map((match) => {
    const opponent = match.teams.find((team) => nameKey(team.name) !== myTeamKey) || { name: "Opponent" };
    const opponentStats = teamStats.get(nameKey(opponent.name)) || {};
    const opponentChaseAvg = opponentStats.avgChase || opponentStats.avgFor || divisionPar;
    const opponentFirstAvg = opponentStats.avgFirstInnings || opponentStats.avgFor || divisionPar;
    const targetBatFirst = Math.max(125, Math.round(Math.max(divisionPar + 10, opponentChaseAvg + 16, (opponentStats.avgAgainst || divisionPar) + 8)));
    const restrictTarget = Math.max(95, Math.round(Math.min(divisionPar, opponentFirstAvg) - 10));
    const opponentStrongChase = (opponentStats.chaseWinRate || 0) >= 55 || opponentChaseAvg >= divisionPar;
    const zebrasStrongChase = (zebras.chaseWinRate || 0) >= 50;
    const toss = opponentStrongChase ? "Bat first" : zebrasStrongChase ? "Bowl first" : "Bat first";
    return {
      date: match.date,
      opponent: opponent.name,
      ground: match.ground,
      toss,
      targetBatFirst,
      restrictIfBowlingFirst: restrictTarget,
      approach: [
        opponentStrongChase ? "Do not leave a par chase; push first innings above their chase comfort zone." : "Their chase profile is manageable; scoreboard pressure should work.",
        `Treat ${divisionPar} as DivC par and aim for ${targetBatFirst}+ when batting first.`,
        `When bowling first, keep them near ${restrictTarget} or below and attack wickets in the middle overs.`,
      ],
      opponentStats: {
        record: opponentStats.record || "No completed scorecards read",
        avgFor: opponentStats.avgFor || 0,
        avgAgainst: opponentStats.avgAgainst || 0,
        avgFirstInnings: opponentStats.avgFirstInnings || 0,
        avgChase: opponentStats.avgChase || 0,
        chaseWinRate: opponentStats.chaseWinRate || 0,
        topBatters: opponentStats.topBatters || [],
        topBowlers: opponentStats.topBowlers || [],
      },
    };
  });
}

function normalizeScheduleMatch(row) {
  const teams = row.teams?.length ? row.teams : [row["Team One"], row["Team two"], row["Team Two"]].filter(Boolean).map((name) => ({ name }));
  return {
    date: row.Date || row.date || "",
    matchType: row["Match Type"] || "",
    teams,
    ground: row.Ground || row.Venue || "",
    matchId: row.matchId || "",
  };
}

function parseWinner(result) {
  const match = cleanText(result).match(/^(.+?)\s+won by/i);
  return match ? match[1] : "";
}

function parseWickets(totalText) {
  const match = cleanText(totalText).match(/\((\d+)\s+wickets?/i);
  return match ? Number(match[1]) : 10;
}

function parseDate(value) {
  const text = cleanText(value);
  const match = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (match) {
    return new Date(`${match[3]}-${match[1]}-${match[2]}T00:00:00-04:00`);
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? new Date(0) : date;
}

function scale(value, values) {
  const numeric = values.filter((item) => Number.isFinite(item));
  if (!numeric.length) return 0;
  const min = Math.min(...numeric);
  const max = Math.max(...numeric);
  if (max === min) return value > 0 ? 1 : 0;
  return Math.max(0, Math.min(1, (value - min) / (max - min)));
}

function sum(values) {
  return values.reduce((total, value) => total + (Number(value) || 0), 0);
}

function avg(values) {
  const numeric = values.filter((value) => Number.isFinite(value) && value > 0);
  return numeric.length ? sum(numeric) / numeric.length : 0;
}

function round(value, digits = 0) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

async function analyzeOnly() {
  const data = JSON.parse(await fs.readFile(outFile, "utf8"));
  data.analysis = buildAnalysis(data);
  data.analyzedAt = new Date().toISOString();
  await fs.writeFile(outFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  console.log(`Re-analyzed ${outFile}`);
  printSummary(data);
}

async function profilesOnly() {
  const data = JSON.parse(await fs.readFile(outFile, "utf8"));
  const client = await connectToBrowser();
  try {
    data.roster.profiles = await readPlayerProfiles(client, data.roster.players || []);
    data.analysis = buildAnalysis(data);
    data.analyzedAt = new Date().toISOString();
    await fs.writeFile(outFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    console.log(`Updated roster profiles in ${outFile}`);
    printSummary(data);
  } finally {
    client.close();
  }
}

function printSummary(data) {
  const summary = data.analysis.summary;
  console.log(`Summary: ${summary.teamName}, ${summary.leagueName}, ${summary.group}`);
  console.log(`Roster: ${summary.rosterCount}; DivC teams: ${summary.divisionTeams}; scorecards read: ${summary.scorecardsRead}`);
  if (data.analysis.upcoming.length) {
    console.log(`Next opponent: ${data.analysis.upcoming[0].opponent} on ${data.analysis.upcoming[0].date}`);
  }
}

(config.profilesOnly === "true" ? profilesOnly() : config.analyzeOnly === "true" ? analyzeOnly() : scrape()).catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
