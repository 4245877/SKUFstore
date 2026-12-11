// Mirrors catalogSourceText in SKUFnya apps/api/src/modules/catalog/catalog-editorial.ts.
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

const sourceText = new RegExp(`(?<![\\p{L}\\p{N}])(?:${forbidden.join('|')})(?![\\p{L}\\p{N}])`, 'giu');

function comparable(value) {
  return value.normalize('NFKC').replace(/[\u00ad\u200b-\u200d\ufeff]/gu, '');
}

/** Every distinct manufacturing-source term found in the text. */
export function findCatalogSourceTerms(text) {
  return [...new Set([...comparable(String(text)).matchAll(sourceText)].map(([match]) => match))];
}
