// Mirrors the rules in SKUFnya apps/api/src/modules/catalog/catalog-editorial.ts.
// The API rejects these terms when the catalogue is edited; the export check
// uses the same patterns so interface copy and every published file are held
// to the same rule before a release reaches GitHub Pages.
const gap = '[^\\p{L}\\p{N}]*';
const dimension = `(?:3${gap}[dд]|three${gap}dimensional)`;
const processName = 'print(?:able|ing|ed|ers?)?|pringting|printng|pritning|печат\\p{L}*|друк\\p{L}*|пр[иі]нт\\p{L}*|pechat\\p{L}*|druk\\p{L}*|druck\\p{L}*|imprim\\p{L}*|impress?(?:i[oó]n|[aã]o)|stamp[ae]|tisk';
const printProcess = `${dimension}${gap}(?:${processName})`;
const model = '(?:models?|figures?|figurines?|модел\\p{L}*|модель|файли?|файл[ыа])';
const forbidden = [
  printProcess,
  `(?:${processName})${gap}(?:en${gap}|em${gap}|in${gap})?${dimension}`,
  `(?:тр[её]хмерн\\p{L}*|три(?:вимірн|мірн)\\p{L}*|трьохвимірн\\p{L}*)${gap}(?:печат\\p{L}*|друк\\p{L}*)`,
  `${model}${gap}(?:для|for)${gap}(?:друк\\p{L}*|печат\\p{L}*|printing)`,
  `${dimension}${gap}${model}${gap}(?:для|for)${gap}(?:друк\\p{L}*|печат\\p{L}*|printing)`,
  `(?:для|for|ready${gap}to)${gap}(?:друк\\p{L}*|печат\\p{L}*|print(?:ing)?)`,
  `(?:resin|fdm|sla|sls|msla|фотополімерн\\p{L}*|фотополимерн\\p{L}*)${gap}(?:${processName})`,
  `printed${gap}(?:in|from|using)${gap}resin`,
  `(?:resin${gap})?пр[иі]нтер\\p{L}*`,
  `(?:additive${gap}manufactur\\p{L}*|адитивн\\p{L}*${gap}виробництв\\p{L}*|аддитивн\\p{L}*${gap}производств\\p{L}*|stereolithograph\\p{L}*|стереолитограф\\p{L}*|стереолітограф\\p{L}*)`,
  `(?:printable${gap}(?:models?|files?|figures?|figurines?)|cults${gap}3d|pre${gap}supported|netfabb|chitubox|fdm|msla|stl|obj|3mf)`,
];

// A file label also comes fused to a neighbouring code or name: SSTL-…,
// STLBIG-…, StudioSTL. Inside a word the same letters are ordinary text
// (Demon Castle), so a fused label counts only at a word's start or end.
const fusedFileLabel = '[\\p{L}\\p{N}]*(?:stl|3mf)|(?:stl|3mf)[\\p{L}\\p{N}]*';
// Whole code segments, as in a retail SKU or a manufacturer part number.
const sourceCodeSegment = /(^|[._-])(?:[A-Z0-9]*(?:STL|3MF)|(?:STL|3MF)[A-Z0-9]*|OBJ|FDM|MSLA|SLA|SLS|CULTS3D|CULTS|C3D|S3DP|3DP)(?=$|[._-])/gi;

function bounded(patterns) {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${patterns.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
}
const sourceText = bounded(forbidden);
const catalogueValueText = bounded([...forbidden, fusedFileLabel]);

function comparable(value) {
  return value.normalize('NFKC').replace(/[\u00ad\u200b-\u200d\ufeff]/gu, '');
}

function distinct(matches) {
  return [...new Set(matches)];
}

/**
 * Every distinct manufacturing-source term found in the text. Safe for whole
 * files: published pages also carry random IDs, whose tail can end in a file
 * label's letters, so fused labels are left to the catalogue checks below.
 */
export function findCatalogSourceTerms(text) {
  return distinct([...comparable(String(text)).matchAll(sourceText)].map(([match]) => match));
}

/** Terms in one catalogue text value (title, description, alt text...), as the API finds them. */
export function findCatalogValueSourceTerms(value) {
  return distinct([...comparable(String(value)).matchAll(catalogueValueText)].map(([match]) => match));
}

/** Terms in a retail SKU or another code, as the API's SKU check finds them. */
export function findCatalogCodeSourceTerms(code) {
  const segments = [...String(code).matchAll(sourceCodeSegment)].map(([match, delimiter]) => match.slice(delimiter.length));
  return distinct([...findCatalogValueSourceTerms(code), ...segments]);
}
