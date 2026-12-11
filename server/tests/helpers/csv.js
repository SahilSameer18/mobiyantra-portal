// Independent test-side decoder: preserves quoted commas, doubled quotes and CR/LF.
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '"') {
      if (quoted && text[index + 1] === '"') { cell += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && character === ',') { row.push(cell); cell = ''; }
    else if (!quoted && (character === '\n' || character === '\r')) {
      if (character === '\r' && text[index + 1] === '\n') index++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += character;
  }
  if (quoted) throw new Error('Unclosed CSV field');
  if (row.length || cell.length) { row.push(cell); rows.push(row); }
  const [headers, ...records] = rows;
  if (records.some(record => record.length !== headers.length)) throw new Error('CSV column count mismatch');
  return { headers, rows: records.map(record => Object.fromEntries(headers.map((header, index) => [header, record[index]]))) };
}
