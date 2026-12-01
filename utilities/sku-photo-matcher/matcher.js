import {csvRows} from '../csv-column-mapper/csv.js';

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_ENTRIES = 5000;
const separators = ['-', '_', ' '];

function checkSize(text, label) {
  if (text.length > MAX_BYTES || new TextEncoder().encode(text).length > MAX_BYTES) {
    throw new Error(label + ' exceeds the 2 MiB limit.');
  }
  if (text.includes('\0')) throw new Error(label + ' contains a null character. Check the text encoding.');
}

export function readColumns(text) {
  checkSize(text, 'Supplier CSV');
  const headers = csvRows(text).next().value?.cells;
  if (!headers) throw new Error('Open or paste a supplier CSV with a header.');
  const keys = headers.map(name => name.trim().toLowerCase());
  if (keys.length > 128 || headers.join('').length > 8192) throw new Error('Use up to 128 columns and shorten the headings.');
  if (keys.includes('') || new Set(keys).size !== keys.length) throw new Error('Give each CSV column a distinct, nonblank heading.');
  return headers;
}

function indexProducts(text, column) {
  const headers = readColumns(text);
  if (!Number.isInteger(column) || column < 0 || column >= headers.length) throw new Error('Choose the SKU column.');
  const products = new Map();
  const awCodes = new Map();
  const byStyle = new Map(separators.map(separator => [separator, new Map()]));
  const rows = csvRows(text);
  rows.next();
  for (const {cells, start} of rows) {
    if (products.size === MAX_ENTRIES) throw new Error('Use up to 5,000 product rows per catalogue.');
    if (cells.length !== headers.length) throw new Error('Line ' + start + ' has ' + cells.length + ' fields. The header has ' + headers.length + '.');
    const sku = cells[column];
    if (!sku.trim()) throw new Error('Blank SKU on line ' + start + '. Give each product a SKU.');
    if (sku.length > 200) throw new Error('The SKU on line ' + start + ' exceeds Filename Cleaner’s 200-character prefix limit.');
    if (products.has(sku)) throw new Error('Duplicate SKU on lines ' + products.get(sku).line + ' and ' + start + '. Keep one row per SKU.');
    const product = {sku, line: start, matched: false, review: false};
    products.set(sku, product);
    const literalPrefix = sku.trim().normalize('NFC').toLowerCase();
    const words = literalPrefix.match(/[\p{L}\p{N}\p{M}]+/gu);
    if (!words || !/[\p{L}\p{N}]/u.test(sku) || /[\\/]/.test(sku)) continue;
    if (!awCodes.has(literalPrefix)) awCodes.set(literalPrefix, []);
    awCodes.get(literalPrefix).push(product);
    for (const [separator, groups] of byStyle) {
      // Existing stock photos can keep the original SKU. Filename Cleaner also joins its words using this separator.
      for (const prefix of new Set([literalPrefix, words.join(separator)])) {
        if (!groups.has(prefix)) groups.set(prefix, []);
        groups.get(prefix).push(product);
      }
    }
  }
  if (!products.size) throw new Error('Add at least one product row beneath the CSV header.');
  // BOX__1 can mean AW code BOX, or position 1 for a literal SKU ending in "_".
  // Keep both candidates in the numbered lookup so an overlap goes to review.
  const underscorePrefixes = byStyle.get('_');
  for (const [code, candidates] of awCodes) {
    const prefix = code + '_';
    const numbered = underscorePrefixes.get(prefix);
    underscorePrefixes.set(prefix, numbered ? numbered.concat(candidates) : candidates);
  }
  const fieldNames = headers.map(name => name.trim().toLowerCase());
  const awExport = fieldNames[column] === 'product code' && fieldNames.includes('family code') && fieldNames.includes('images');
  return {products, byStyle, awCodes, awExport};
}

export function matchPhotos(csv, column, names) {
  const {products, byStyle, awCodes, awExport} = indexProducts(csv, column);
  checkSize(names, 'Filename list');
  const paths = names.split(/\r\n|\r|\n/).filter(line => line.trim());
  if (paths.length === 0) throw new Error('Choose photos or paste their filenames.');
  if (paths.length > MAX_ENTRIES) throw new Error('Use up to 5,000 filenames per check.');

  const findings = [];
  const references = new Map();
  const ambiguousGroups = new Map();
  for (const path of paths) {
    const basename = path.split(/[\\/]/).at(-1);
    const extension = /\.(?:jpe?g|png|webp)$/i.exec(basename);
    if (!extension) {
      findings.push({kind: 'Skipped', path, sku: '', detail: 'Unsupported file extension.'});
      continue;
    }
    const stem = basename.slice(0, extension.index);
    const suffix = /([-_ ])([0-9]+)$/u.exec(stem);
    if (!suffix) {
      findings.push({kind: 'Unmatched photo', path, sku: '', detail: 'Expected a numbered photo filename or an AW Dropship product code followed by __ and digits.'});
      continue;
    }
    const prefix = stem.slice(0, suffix.index).normalize('NFC').toLowerCase();
    const doubleUnderscore = suffix[1] === '_' && prefix.endsWith('_');
    const singleAw = awExport && suffix[1] === '_' && !doubleUnderscore;
    const awFormat = doubleUnderscore || singleAw;
    const aw = awFormat ? awCodes.get(doubleUnderscore ? prefix.slice(0, -1) : prefix) : undefined;
    const position = suffix[2].length <= 6 ? Number(suffix[2]) : 0;
    const candidates = position && !singleAw ? byStyle.get(suffix[1]).get(prefix) : aw;
    if (!candidates) {
      const detail = !position && !awFormat
        ? 'Use a positive photo position of up to six digits.'
        : 'No catalogue SKU matches this filename prefix.';
      findings.push({kind: 'Unmatched photo', path, sku: '', detail});
      continue;
    }
    if (candidates.length > 1) {
      if (!ambiguousGroups.has(candidates)) {
        for (const product of candidates) product.review = true;
        const index = ambiguousGroups.size + 1;
        ambiguousGroups.set(candidates, {
          index,
          label: candidates.length <= 8 ? candidates.map(product => product.sku).join(' / ') : candidates.length + ' SKUs (group ' + index + ')',
        });
      }
      const group = ambiguousGroups.get(candidates);
      findings.push({kind: 'Needs review', path, sku: group.label, detail: 'Multiple SKUs share this prefix. Check the original photo or naming map against group ' + group.index + ' in the report.'});
      continue;
    }
    const product = candidates[0];
    // Supplier numbers are opaque text. Ordinary positions are integers, so 01 equals 1.
    const reference = aw ? suffix[2] : position;
    if (!references.has(product)) references.set(product, new Map());
    const productReferences = references.get(product);
    if (!productReferences.has(reference)) productReferences.set(reference, []);
    const detail = aw ? 'AW Dropship photo number ' + reference + '.' : 'Position ' + position + '.';
    const finding = {kind: 'Matched', path, sku: product.sku, detail};
    findings.push(finding);
    productReferences.get(reference).push(finding);
  }

  if (findings.every(finding => finding.kind === 'Skipped')) throw new Error('Choose at least one JPG, JPEG, PNG or WebP filename.');
  for (const [product, productReferences] of references) {
    for (const [reference, photos] of productReferences) {
      if (photos.length === 1) {
        product.matched = true;
      } else {
        product.review = true;
        for (const photo of photos) {
          photo.kind = 'Needs review';
          const label = typeof reference === 'string' ? 'share AW Dropship photo number ' : 'claim position ';
          photo.detail = photos.length + ' filenames ' + label + reference + '.';
        }
      }
    }
  }
  let covered = 0;
  for (const product of products.values()) {
    if (product.matched) covered++;
    else if (!product.review) findings.push({kind: 'Missing photos', path: '', sku: product.sku, detail: 'No matching photo in this selection.'});
  }
  const counts = {'Matched': 0, 'Missing photos': 0, 'Unmatched photo': 0, 'Needs review': 0, 'Skipped': 0};
  for (const finding of findings) counts[finding.kind]++;
  return {findings, counts, covered, pending: products.size - covered - counts['Missing photos'], total: products.size, ambiguousGroups};
}
