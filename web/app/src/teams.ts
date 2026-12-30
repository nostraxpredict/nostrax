// NBA teams: full name and the two colours of the team (box and edge). The pictures of the teams belong to the league, so the page shows a badge with the short name.
const teams: Record<string, [name: string, color: string, edge: string]> = {
  ATL: ["Atlanta Hawks", "#c8102e", "#fdb927"], BOS: ["Boston Celtics", "#007a33", "#ffffff"], BKN: ["Brooklyn Nets", "#000000", "#ffffff"], CHA: ["Charlotte Hornets", "#1d1160", "#00a3b4"], CHI: ["Chicago Bulls", "#ce1141", "#000000"],
  CLE: ["Cleveland Cavaliers", "#860038", "#fdbb30"], DAL: ["Dallas Mavericks", "#00538c", "#b8c4ca"], DEN: ["Denver Nuggets", "#0e2240", "#fec524"], DET: ["Detroit Pistons", "#c8102e", "#1d42ba"], GSW: ["Golden State Warriors", "#1d428a", "#ffc72c"],
  HOU: ["Houston Rockets", "#ce1141", "#c4ced4"], IND: ["Indiana Pacers", "#002d62", "#fdbb30"], LAC: ["LA Clippers", "#c8102e", "#1d428a"], LAL: ["Los Angeles Lakers", "#552583", "#fdb927"], MEM: ["Memphis Grizzlies", "#5d76a9", "#12173f"],
  MIA: ["Miami Heat", "#98002e", "#f9a01b"], MIL: ["Milwaukee Bucks", "#00471b", "#eee1c6"], MIN: ["Minnesota Timberwolves", "#0c2340", "#78be20"], NOP: ["New Orleans Pelicans", "#0c2340", "#c8a26b"], NYK: ["New York Knicks", "#006bb6", "#f58426"],
  OKC: ["Oklahoma City Thunder", "#007ac1", "#ef3b24"], ORL: ["Orlando Magic", "#0077c0", "#c4ced4"], PHI: ["Philadelphia 76ers", "#006bb6", "#ed174c"], PHX: ["Phoenix Suns", "#1d1160", "#e56020"], POR: ["Portland Trail Blazers", "#e03a3e", "#000000"],
  SAC: ["Sacramento Kings", "#5a2d81", "#b4bcc2"], SAS: ["San Antonio Spurs", "#000000", "#c4ced4"], TOR: ["Toronto Raptors", "#ce1141", "#000000"], UTA: ["Utah Jazz", "#3e2680", "#6cace4"], WAS: ["Washington Wizards", "#002b5c", "#e31837"],
};
const other: Record<string, string> = { GS: "GSW", NY: "NYK", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS", BRK: "BKN", PHO: "PHX", CHO: "CHA" };
/** a team we do not know (another league) keeps its own label and a neutral colour */
export const team = (label: string, name = label) => {
  const code = label.toUpperCase(),
    t = teams[other[code] ?? code];
  return { code: label, name: t?.[0] ?? name, color: t?.[1] ?? "#555", edge: t?.[2] ?? "#777" };
};
