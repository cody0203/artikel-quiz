import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DER_ARTIKEL_URL = 'https://der-artikel.de/artikeltraining.html';
const WIKTIONARY_CSV_URL = 'https://raw.githubusercontent.com/gambolputty/german-nouns/main/german_nouns/nouns.csv';
const CEFR_BASE_URL = 'https://raw.githubusercontent.com/IamHamud/German-Language-Community/main/data/vocabulary';
const LEVELS = ['a1', 'a2', 'b1', 'b2', 'c1'];

const GENUS_TO_ARTICLE = { m: 'der', f: 'die', n: 'das' };

function parseCsvRow(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

function cleanMeaning(raw) {
  if (!raw) return '';
  let s = String(raw)
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  s = parts.slice(0, 2).join(', ');
  if (s.length > 52) {
    s = parts[0].slice(0, 52).trim();
  }
  return s.replace(/[.,;]+$/, '');
}

async function fetchWiktionaryOracle() {
  console.log('Fetching WiktionaryDE gender oracle...');
  const res = await fetch(WIKTIONARY_CSV_URL);
  if (!res.ok) throw new Error(`WiktionaryDE HTTP ${res.status}`);
  const text = await res.text();
  const lines = text.split(/\r?\n/);

  const oracle = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = parseCsvRow(line);
    const lemma = (cols[0] || '').trim();
    const pos = cols[1] || '';
    const genus = (cols[2] || '').trim();
    const genus1 = (cols[3] || '').trim();
    const genus2 = (cols[4] || '').trim();

    if (!lemma || lemma.startsWith('-') || lemma.endsWith('-')) continue;
    if (!pos.includes('Substantiv')) continue;
    if (pos.includes('Affix') || pos.includes('Suffix') || pos.includes('Präfix')) continue;

    const article = GENUS_TO_ARTICLE[genus];
    if (!article || genus1 || genus2) {
      if (oracle.has(lemma)) oracle.get(lemma).ambiguous = true;
      continue;
    }

    const existing = oracle.get(lemma);
    if (!existing) {
      oracle.set(lemma, { article, ambiguous: false });
    } else if (existing.article !== article) {
      existing.ambiguous = true;
    }
  }
  console.log(`Loaded ${oracle.size} lemmas from WiktionaryDE.`);
  return oracle;
}

async function fetchDerArtikel() {
  console.log('Fetching der-artikel.de...');
  const res = await fetch(DER_ARTIKEL_URL);
  if (!res.ok) throw new Error(`der-artikel.de HTTP ${res.status}`);
  const html = await res.text();
  const match = html.match(/var\s+list\s*=\s*(\[[\s\S]*?\]);/);
  if (!match) throw new Error('Could not locate noun list in der-artikel.de');

  const rawList = JSON.parse(match[1]);
  const out = [];
  for (const entry of rawList) {
    const parts = entry.split('#').map((s) => s.trim());
    if (parts.length < 2) continue;
    const [article, word, meaning = ''] = parts;
    if (!['der', 'die', 'das'].includes(article) || !word) continue;
    out.push({ article, word, meaning: cleanMeaning(meaning), level: 'A1' });
  }
  console.log(`Fetched ${out.length} raw entries from der-artikel.de.`);
  return out;
}

async function fetchCefrNouns(oracle) {
  const out = [];
  let corrected = 0;
  let skipped = 0;

  for (const lv of LEVELS) {
    const url = `${CEFR_BASE_URL}/${lv}.jsonl`;
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`Skipping ${lv.toUpperCase()}: HTTP ${res.status}`);
      continue;
    }
    const text = await res.text();
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (item.pos !== 'noun') continue;
      const word = (item.german || '').trim();
      if (!word || !/^[A-ZÄÖÜ][A-Za-zÄÖÜäöüß-]+$/.test(word)) {
        skipped++;
        continue;
      }

      const ref = oracle.get(word);
      if (!ref || ref.ambiguous) {
        skipped++;
        continue;
      }
      if (item.gender && item.gender !== ref.article) {
        corrected++;
      }

      const meaning = cleanMeaning(item.english);
      if (!meaning) {
        skipped++;
        continue;
      }

      out.push({
        article: ref.article,
        word,
        meaning,
        level: lv.toUpperCase(),
      });
    }
  }
  console.log(`CEFR nouns verified: ${out.length} (gender corrected: ${corrected}, skipped unverified/ambiguous: ${skipped})`);
  return out;
}

async function crawl() {
  const [oracle, derArtikelList] = await Promise.all([
    fetchWiktionaryOracle(),
    fetchDerArtikel(),
  ]);
  const cefrList = await fetchCefrNouns(oracle);

  const byWord = new Map();

  for (const item of derArtikelList) {
    const ref = oracle.get(item.word);
    const article = ref && !ref.ambiguous ? ref.article : item.article;
    if (!byWord.has(item.word)) {
      byWord.set(item.word, {
        article,
        word: item.word,
        meaning: item.meaning,
        level: item.level,
      });
    }
  }

  for (const item of cefrList) {
    if (!byWord.has(item.word)) {
      byWord.set(item.word, {
        article: item.article,
        word: item.word,
        meaning: item.meaning,
        level: item.level,
      });
    }
  }

  const nouns = Array.from(byWord.values());
  const byLevel = {};
  const byArticle = { der: 0, die: 0, das: 0 };
  for (const n of nouns) {
    byLevel[n.level] = (byLevel[n.level] || 0) + 1;
    byArticle[n.article]++;
  }

  fs.writeFileSync(path.join(__dirname, 'nouns.json'), JSON.stringify(nouns, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(__dirname, 'nouns.js'),
    `window.ARTIKEL_NOUNS = ${JSON.stringify(nouns)};\n`,
    'utf8'
  );

  console.log(JSON.stringify({ total: nouns.length, byArticle, byLevel }, null, 2));
}

crawl().catch((err) => {
  console.error(err);
  process.exit(1);
});
