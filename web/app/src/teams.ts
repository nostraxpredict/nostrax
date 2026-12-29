// NBA teams: full name and colour. The pictures of the teams belong to the league, so the page shows a badge with the short name.
const teams: Record<string, [string, string]> = {
  ATL: ["Atlanta Hawks", "#c8102e"], BOS: ["Boston Celtics", "#008557"], BKN: ["Brooklyn Nets", "#4a4a4a"], CHA: ["Charlotte Hornets", "#00788c"], CHI: ["Chicago Bulls", "#ce1141"],
  CLE: ["Cleveland Cavaliers", "#a0265d"], DAL: ["Dallas Mavericks", "#0b5fb0"], DEN: ["Denver Nuggets", "#2157a8"], DET: ["Detroit Pistons", "#c8102e"], GSW: ["Golden State Warriors", "#1d428a"],
  HOU: ["Houston Rockets", "#ce1141"], IND: ["Indiana Pacers", "#1f4b8f"], LAC: ["LA Clippers", "#c8102e"], LAL: ["Los Angeles Lakers", "#834abd"], MEM: ["Memphis Grizzlies", "#4c6a9b"],
  MIA: ["Miami Heat", "#b3123c"], MIL: ["Milwaukee Bucks", "#186240"], MIN: ["Minnesota Timberwolves", "#236192"], NOP: ["New Orleans Pelicans", "#1c4a7e"], NYK: ["New York Knicks", "#d9631e"],
  OKC: ["Oklahoma City Thunder", "#0a72b5"], ORL: ["Orlando Magic", "#0077c0"], PHI: ["Philadelphia 76ers", "#1059a8"], PHX: ["Phoenix Suns", "#bd4f30"], POR: ["Portland Trail Blazers", "#d0343a"],
  SAC: ["Sacramento Kings", "#6a3f98"], SAS: ["San Antonio Spurs", "#5d666d"], TOR: ["Toronto Raptors", "#c81532"], UTA: ["Utah Jazz", "#5b3a94"], WAS: ["Washington Wizards", "#234f8c"],
};
const other: Record<string, string> = { GS: "GSW", NY: "NYK", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS", BRK: "BKN", PHO: "PHX", CHO: "CHA" };
/** a team we do not know (another league) keeps its own label and a neutral colour */
export const team = (label: string, name = label) => {
  const code = label.toUpperCase(),
    t = teams[other[code] ?? code];
  return { code: label, name: t?.[0] ?? name, color: t?.[1] ?? "#555" };
};
