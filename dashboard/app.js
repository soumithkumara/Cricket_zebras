const state = {
  data: null,
};

const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function scoreClass(score) {
  if (score >= 72) return "score";
  if (score >= 55) return "score mid";
  return "score low";
}

function html(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMetric(label, value, note = "") {
  return `
    <article class="metric">
      <div class="label">${html(label)}</div>
      <div class="value">${html(value)}</div>
      <div class="note">${html(note)}</div>
    </article>
  `;
}

function renderTable(target, headers, rows) {
  document.querySelector(target).innerHTML = `
    <thead>
      <tr>${headers.map((header) => `<th>${html(header)}</th>`).join("")}</tr>
    </thead>
    <tbody>
      ${rows.join("") || `<tr><td colspan="${headers.length}">No data available.</td></tr>`}
    </tbody>
  `;
}

function optionCell(option) {
  if (!option) return "";
  return `
    <div class="name-cell">${html(option.name)} <span class="${scoreClass(option.score)}">${option.score}</span></div>
    <div class="subtle">${html(option.selection || "")}</div>
    <div class="subtle">${html(option.reason)}</div>
    <div class="subtle">Runs ${html(option.stats?.runs ?? "")}, Avg ${html(option.stats?.average ?? "")}, SR ${html(option.stats?.strikeRate ?? "")}, Wkts ${html(option.stats?.wickets ?? "")}</div>
  `;
}

function bowlingOptionCell(option) {
  if (!option) return "";
  return `
    <div class="name-cell">${html(option.name)} <span class="${scoreClass(option.score)}">${option.score}</span></div>
    <div class="subtle">${html(option.selection || "")}</div>
    <div class="subtle">${html(option.reason)}</div>
    <div class="subtle">Overs ${html(option.stats?.overs ?? "")}, Wkts ${html(option.stats?.wickets ?? "")}, Econ ${html(option.stats?.economy ?? "")}, Wides ${html(option.stats?.wides ?? "")}</div>
  `;
}

function renderSummary(data) {
  const summary = data.analysis.summary;
  const next = data.analysis.upcoming[0];
  document.querySelector("#summary").innerHTML = [
    renderMetric("Record", summary.record || "n/a", `${summary.teamMatchesRead} team scorecards read`),
    renderMetric("Roster", summary.rosterCount, `${summary.group || "Group"} in DivC`),
    renderMetric("Division Par", summary.divisionFirstInningsPar || "n/a", "Average first innings score"),
    renderMetric("Scorecards", summary.scorecardsRead, `${summary.divisionTeams} DivC teams`),
    renderMetric("Next", next ? next.opponent : "No future match found", next ? next.date : "Schedule may be complete"),
  ].join("");
}

function renderLineup(data) {
  renderTable(
    "#batting-table",
    ["Pos", "Role", "Primary XI", "Alternate"],
    data.analysis.battingRecommendations.map((row) => `
      <tr>
        <td>${row.position}</td>
        <td>${html(row.role)}</td>
        <td>${optionCell(row.options[0])}</td>
        <td>${optionCell(row.options[1])}</td>
      </tr>
    `),
  );

  renderTable(
    "#bowling-table",
    ["Role", "Profile", "Primary Unit", "Alternate"],
    data.analysis.bowlingRecommendations.map((row) => `
      <tr>
        <td class="name-cell">${html(row.label)}</td>
        <td>${html(row.profile)}</td>
        <td>${bowlingOptionCell(row.options[0])}</td>
        <td>${bowlingOptionCell(row.options[1])}</td>
      </tr>
    `),
  );
}

function renderOpponents(data) {
  const grid = document.querySelector("#opponent-grid");
  if (!data.analysis.upcoming.length) {
    grid.innerHTML = `<div class="opponent-card">No upcoming Zebras X1 fixtures were found in the scraped schedule.</div>`;
    return;
  }
  grid.innerHTML = data.analysis.upcoming.map((match) => `
    <article class="opponent-card">
      <h3>${html(match.date)} vs ${html(match.opponent)}</h3>
      <div class="subtle">${html(match.ground || "Ground not listed")}</div>
      <div class="opponent-meta">
        <div class="pill"><strong>${html(match.toss)}</strong><span>Toss call</span></div>
        <div class="pill"><strong>${html(match.targetBatFirst)}+</strong><span>Bat-first target</span></div>
        <div class="pill"><strong>${html(match.restrictIfBowlingFirst)}</strong><span>Keep them under</span></div>
      </div>
      <div class="subtle">Opponent record ${html(match.opponentStats.record)} | Avg for ${fmt.format(match.opponentStats.avgFor || 0)} | Chase win ${fmt.format(match.opponentStats.chaseWinRate || 0)}%</div>
      <ul class="approach">
        ${match.approach.map((item) => `<li>${html(item)}</li>`).join("")}
      </ul>
    </article>
  `).join("");
}

function renderPlayers(data) {
  renderTable(
    "#players-table",
    ["Player", "Role", "Styles", "Batting", "Bowling"],
    data.analysis.players.map((player) => `
      <tr>
        <td class="name-cell">${html(player.name)}</td>
        <td>${html(player.role)}</td>
        <td>
          <div>${html(player.profile?.battingStyle || "")}</div>
          <div class="subtle">${html(player.profile?.bowlingStyle || "")}</div>
        </td>
        <td>Runs ${html(player.batting.statRuns || player.batting.runs)} | Avg ${html(Math.round((player.batting.avg || 0) * 10) / 10)} | SR ${html(Math.round((player.batting.sr || 0) * 10) / 10)}</td>
        <td>Wkts ${html(player.bowling.statWickets || player.bowling.wickets)} | Econ ${html(Math.round((player.bowling.economy || 0) * 100) / 100)} | Dots ${html(Math.round((player.bowling.dotPct || 0) * 1000) / 10)}%</td>
      </tr>
    `),
  );
}

function renderDivision(data) {
  const teamsByName = new Map(data.league.teams.map((team) => [team.name.toLowerCase(), team]));
  renderTable(
    "#division-table",
    ["Team", "Group", "Record", "Avg For", "Avg Against", "Top Bat", "Top Bowl"],
    data.analysis.teamStats.map((team) => {
      const meta = teamsByName.get(team.name.toLowerCase()) || {};
      return `
        <tr>
          <td class="name-cell">${html(team.name)}</td>
          <td>${html(meta.group || "")}</td>
          <td>${html(team.record)}</td>
          <td>${html(team.avgFor || 0)}</td>
          <td>${html(team.avgAgainst || 0)}</td>
          <td>${html(team.topBatters?.[0]?.name || "")} <span class="subtle">${html(team.topBatters?.[0]?.runs || "")}</span></td>
          <td>${html(team.topBowlers?.[0]?.name || "")} <span class="subtle">${html(team.topBowlers?.[0]?.wickets || "")}</span></td>
        </tr>
      `;
    }),
  );
}

function wireTabs() {
  document.querySelectorAll(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((tab) => tab.classList.remove("active"));
      document.querySelectorAll(".panel").forEach((panel) => panel.classList.remove("active"));
      button.classList.add("active");
      document.querySelector(`#${button.dataset.tab}`).classList.add("active");
    });
  });
}

async function load() {
  const response = await fetch("/data/cricclubs-data.json", { cache: "no-store" });
  if (!response.ok) throw new Error("Run the refresh script first.");
  const data = await response.json();
  state.data = data;
  document.querySelector("#status").textContent = `Refreshed ${new Date(data.fetchedAt).toLocaleString()} from CricClubs`;
  renderSummary(data);
  renderLineup(data);
  renderOpponents(data);
  renderPlayers(data);
  renderDivision(data);
}

wireTabs();
load().catch((error) => {
  document.querySelector("#status").textContent = error.message;
});
