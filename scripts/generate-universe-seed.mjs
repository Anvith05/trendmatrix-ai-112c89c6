#!/usr/bin/env node
// Generates supabase/migrations/*_full_nse_universe.sql from two input CSVs:
//   .secrets/nse/all_nse_symbols.csv  — official NSE equity segment list
//                                       (SYMBOL, NAME OF COMPANY, SERIES, ...)
//   .secrets/nse/nifty500.csv         — Nifty 500 constituents with Industry
//
// Sector assignment (used by the sector-sync agent and sector heatmaps):
//   1. Nifty 500 industry classification when available
//   2. otherwise name/symbol keyword rules
//   3. otherwise "Other"
//
// yahoo_symbol is stored RAW ("M&M.NS"); yahoo.server.ts URL-encodes at
// request time.
//
// Usage: node scripts/generate-universe-seed.mjs

import { readFileSync, writeFileSync, existsSync } from "node:fs";

const ALL = ".secrets/nse/all_nse_symbols.csv";
const N500 = ".secrets/nse/nifty500.csv";
const OUT = "supabase/migrations/20261221100000_full_nse_universe.sql";

function parseCSV(text) {
  const rows = [];
  let row = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.length > 1 || row[0] !== "") rows.push(row);
        row = [];
      } else field += ch;
    }
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// NSE industry group -> app sector bucket (null = refine by name keywords)
const INDUSTRY_MAP = {
  "Financial Services": null,
  "Services": null,
  "Healthcare": "Pharma",
  "Pharmaceuticals": "Pharma",
  "Information Technology": "IT",
  "Software": "IT",
  "Automobile": "Auto",
  "Auto Components": "Auto",
  "Capital Goods": "Capital Goods",
  "Automobile and Auto Components": "Auto",
  "Fast Moving Consumer Goods": "FMCG",
  "Media Entertainment & Publication": "Media",
  "Oil Gas & Consumable Fuels": "Energy",
  "Consumer Services": "Consumer",
  "Construction": "Infrastructure",
  "Construction Materials": "Construction Materials",
  "Metals & Mining": "Metals",
  "Metal": "Metals",
  "Mining": "Metals",
  "Oil Gas & Fuels": "Energy",
  "Oil & Gas": "Energy",
  "Energy": "Energy",
  "Power": "Power",
  "Telecom": "Telecom",
  "Realty": "Realty",
  "Real Estate": "Realty",
  "Consumer Durables": "Consumer",
  "Consumer Goods": "Consumer",
  "Consumer Staples": "FMCG",
  "FMCG": "FMCG",
  "Textiles": "Textiles",
  "Apparel": "Textiles",
  "Media Entertainment": "Media",
  "Media": "Media",
  "Chemicals": "Chemicals",
  "Infrastructure": "Infrastructure",
  "Diversified": "Diversified",
  "Retailing": "Consumer",
  "Hospitality": "Hospitality",
  "Tourism & Hospitality": "Hospitality",
  "Logistics": "Logistics",
  "Transportation": "Logistics",
  "Aviation": "Aviation",
  "Airlines": "Aviation",
  "Aerospace & Defence": "Defence",
  "Defence": "Defence",
  "Banks": "Banking",
  "Banking": "Banking",
  "Insurance": "Insurance",
  "NBFC": "NBFC",
  "Financial Services (NBFC)": "NBFC",
  "Cement": "Cement",
  "Cement & Construction Materials": "Cement",
  "Agri": "Agro",
  "Agriculture": "Agro",
  "Agricultural Products": "Agro",
  "Paper": "Paper",
  "Packaging": "Packaging",
  "Beverages": "FMCG",
  "Food": "FMCG",
  "Personal Care": "FMCG",
  "Household Products": "FMCG",
  "Electrical Equipment": "Capital Goods",
  "Electronic Equipment": "IT",
  "Industrial Manufacturing": "Manufacturing",
  "Industrial Products": "Manufacturing",
  "Engineering": "Capital Goods",
  "Telecommunication": "Telecom",
  "Healthcare Services": "Pharma",
  "Diamonds & Jewellery": "Consumer",
  "Textiles & Apparel": "Textiles",
  "Construction": "Infrastructure",
  "Hotels & Restaurants": "Hospitality",
  "Fertilizers": "Chemicals",
  "Chemicals & Petrochemicals": "Chemicals",
  "Refineries": "Energy",
  "Castings & Forgings": "Manufacturing",
  "Auto Ancillaries": "Auto",
  "IT Products": "IT",
  "IT Services": "IT",
  "Internet & Direct Marketing": "IT",
  "Commercial Vehicles": "Auto",
  "Passenger Cars": "Auto",
  "2/3 Wheelers": "Auto",
  "Tyres": "Auto",
  "Power Generation": "Power",
  "Power Distribution": "Power",
  "Trading": "Diversified",
  "Diversified Financials": "Financial Services",
  "Securities": "Financial Services",
  "Capital Markets": "Financial Services",
  "Finance": "Financial Services",
  "Ratings": "Financial Services",
  "Financial Exchanges": "Financial Services",
  "Other": null,
};

// Strong identity keywords — checked BEFORE the industry classification
// because they pin the app's own taxonomy (Defence, Railways, PSU...) and
// resolve Banking/Insurance/Pharma/IT splits inside broad industries.
const STRONG_KEYWORDS = [
  [/defen[cs]e|aeronautic|shipyard|shipbuilding|missile|ordnance|warfare|naval/i, "Defence"],
  [/railway|irctc|wagon|locomotive|railtel|ircon|rvnl|irfc|rail |coach/i, "Railways"],
  [/\bbank\b|banking/i, "Banking"],
  [/insur/i, "Insurance"],
  [/pharma|life science|biotech|bio-pharm|drug|medical|diagnostic|hospital|health ?care|lab(s|orator)/i, "Pharma"],
  [/softw|technolog|information|computer|software|digital|cyber|e-sol|internet|online/i, "IT"],
];

// General name/symbol keyword rules — used when the industry is unknown.
const KEYWORDS = [
  [/motor|auto( |mobile|mobil)|vehicle|tyre|tire|car |tractor|mobility|scooter|bajaj/i, "Auto"],
  [/steel|metal|alumini|alumini?um|copper|zinc|alloy|iron |foundry|smelt|ore |mining/i, "Metals"],
  [/oil |petro|refin|lubricant|gas |fuel/i, "Energy"],
  [/power|energy|electric|solar|wind |renew|hydro|nuclear|thermal|batter/i, "Power"],
  [/cement|construction|infra|project|builder|civil|contractor|housing|estate|realty|property|concrete/i, "Infrastructure"],
  [/finance|financial|capital|invest|credit|nbfc|hfc|finserv|securities|wealth|mutual|lending|fincorp|financ|money/i, "Financial Services"],
  [/sugar|food|beverage|consumer|fmcg|dairy|agro|tea|coffee|spice|edible|kitchen|personal care|hygiene|cigarette|tobacco|nutrition|bakery/i, "FMCG"],
  [/textile|garment|fashion|cloth|yarn|cotton|silk|wool|denim|apparel/i, "Textiles"],
  [/media|entertain|film|tv |broadcast|studio|music|gaming|animation|advertis|print|publish|news/i, "Media"],
  [/hotel|tourism|travel|hospitality|resort|catering|restaurant/i, "Hospitality"],
  [/telecom|cable|network|broadband|tower|communicat|mobile|telephone/i, "Telecom"],
  [/paper|packaging|carton|corrugat|print/i, "Paper"],
  [/chem|fertiliz|pesticide|agrochem|specialty|coating|paint|dye |pigment/i, "Chemicals"],
  [/diamond|jewel|watch|luxury|retail|store|mart|mall|footwear|leather|appliance|fan |lighting|electricals/i, "Consumer"],
  [/logist|shipping|transport|courier|freight|port |aviation|airline|airways|warehouse/i, "Logistics"],
  [/machine|engineer|tool|pump|bearing|turbine|electrode|equipment|industrial|fabricat|forging|casting|compressor|valve|automation|crane|electrical/i, "Capital Goods"],
  [/plastic|foam|glass|ceramic|sanitary|tile|plywood|laminat|adhesive|marble|granite/i, "Construction Materials"],
  [/plantation|seed|farm|fertiliz|sugar/i, "Agro"],
  [/trading|merchant|export|distribution|marketing|ventures|holdings|industries|enterprises|group|diversified/i, "Diversified"],
];

function classify(industry, name, symbol) {
  for (const [re, sector] of STRONG_KEYWORDS) {
    if (re.test(name) || re.test(symbol)) return sector;
  }
  const key = (industry ?? "").trim();
  const mapped = key ? INDUSTRY_MAP[key] : undefined;
  if (mapped) return mapped;
  for (const [re, sector] of KEYWORDS) {
    if (re.test(name) || re.test(symbol)) return sector;
  }
  if (key && key !== "Other" && key !== "Services") return key; // unmapped industry name, keep it
  return "Other";
}

if (!existsSync(ALL) || !existsSync(N500)) {
  console.error("Missing input CSVs in .secrets/nse/");
  process.exit(1);
}

// Industry map from Nifty 500
const indMap = new Map();
const n5 = parseCSV(readFileSync(N500, "utf8"));
for (const r of n5.slice(1)) {
  if (r.length < 3) continue;
  const [company, industry, symbol] = r;
  if (symbol) indMap.set(symbol.trim().toUpperCase(), { industry: (industry ?? "").trim(), name: (company ?? "").trim() });
}
console.log(`Nifty 500 industry entries: ${indMap.size}`);
console.log(`Unique industries: ${[...new Set([...indMap.values()].map((v) => v.industry))].sort().join(" | ")}`);

const all = parseCSV(readFileSync(ALL, "utf8"));
const seen = new Set();
const values = [];
let skipped = 0;
for (const r of all.slice(1)) {
  if (r.length < 2) continue;
  const symbol = (r[0] ?? "").trim().toUpperCase();
  const name = (r[1] ?? "").trim();
  const series = (r[2] ?? "").trim().toUpperCase();
  if (!symbol || !name) continue;
  if (["SM", "ST", "XT", "DR"].includes(series)) continue; // SME / odd series — keep the mainboard cash segment
  if (seen.has(symbol)) continue;
  seen.add(symbol);
  const ind = indMap.get(symbol);
  const sector = classify(ind?.industry ?? "", name, symbol);
  const yahoo = `${symbol}.NS`;
  const esc = (s) => s.replace(/'/g, "''");
  values.push(`('${esc(symbol)}', '${esc(yahoo)}', '${esc(name)}', '${esc(sector)}')`);
}

console.log(`Universe rows to seed: ${values.length} (skipped ${skipped})`);
const bySector = {};
for (const v of values) {
  const sec = v.slice(v.lastIndexOf("', '") + 4, -2);
  bySector[sec] = (bySector[sec] ?? 0) + 1;
}
console.log("Sector distribution:", JSON.stringify(bySector, null, 0));

const chunks = [];
for (let i = 0; i < values.length; i += 400) chunks.push(values.slice(i, i + 400));
const sql = `-- Auto-generated by scripts/generate-universe-seed.mjs — do not edit by hand.
-- Full NSE equity-segment universe (${values.length} symbols) with sector
-- classification (Nifty 500 industry groups + name heuristics).
-- Curated rows from earlier seeds win on conflict (ON CONFLICT DO NOTHING).

${chunks
  .map(
    (c) =>
      `INSERT INTO public.stock_universe (symbol, yahoo_symbol, name, sector) VALUES\n${c.join(",\n")}\nON CONFLICT (symbol) DO NOTHING;`,
  )
  .join("\n\n")}
`;

writeFileSync(OUT, sql);
console.log(`Wrote ${OUT} (${(sql.length / 1024).toFixed(0)} KB)`);
