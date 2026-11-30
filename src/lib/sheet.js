/* Parse CSV / XLSX lists: column A = email, column B = verify status. */

(function (global) {
  const HEADER_RE = /^(e-?mails?|gmails?)$/i;
  const STATUS_HEADER_RE = /^(status|verify(?:[_\s-]?status)?|verified)$/i;
  const EMAIL_RE =
    /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9])?@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

  function isStrictEmail(value) {
    const email = String(value ?? '').trim();
    if (!email) return false;
    if (/\s/.test(email)) return false;
    if (email.length > 254) return false;
    if (email.includes('..')) return false;
    if ((email.match(/@/g) || []).length !== 1) return false;
    return EMAIL_RE.test(email);
  }

  function normalizeEmail(value) {
    if (!isStrictEmail(value)) return '';
    return String(value).trim().toLowerCase();
  }

  function normalizeVerifyStatus(value) {
    const raw = String(value ?? '')
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (!raw) return 'unknown';
    if (
      ['valid', 'vaild', 'valied', 'verified', 'deliverable', 'ok', 'okay', 'true', 'yes', '1'].includes(
        raw
      )
    ) {
      return 'valid';
    }
    if (['invalid', 'undeliverable', 'bounce', 'bounced', 'false', 'no', '0'].includes(raw)) {
      return 'invalid';
    }
    if (raw === 'unknown') return 'unknown';
    if (['catch_all', 'catchall', 'risky', 'accept_all', 'acceptall'].includes(raw)) {
      return 'risky';
    }
    if (raw === 'error' || raw === 'pending') return raw;
    return 'risky';
  }

  function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  }

  function collectFromRows(rows) {
    const accounts = [];
    const emails = [];
    const seen = new Set();
    let empty = 0;
    let invalid = 0;
    let duplicates = 0;
    if (!rows.length) {
      return { accounts, emails, empty, invalid, duplicates, totalRows: 0 };
    }

    let start = 0;
    let emailCol = 0;
    let statusCol = 1;
    const first = rows[0] || [];
    const headerEmailIdx = first.findIndex((cell) => HEADER_RE.test(String(cell || '').trim()));
    const headerStatusIdx = first.findIndex((cell) => STATUS_HEADER_RE.test(String(cell || '').trim()));
    if (headerEmailIdx >= 0 || headerStatusIdx >= 0) {
      start = 1;
      if (headerEmailIdx >= 0) emailCol = headerEmailIdx;
      statusCol = headerStatusIdx >= 0 ? headerStatusIdx : emailCol + 1;
    }

    for (let i = start; i < rows.length; i += 1) {
      const row = rows[i] || [];
      const raw = emailCol < row.length ? row[emailCol] : '';
      const cell = String(raw ?? '').trim();
      if (!cell) {
        empty += 1;
        continue;
      }
      if (HEADER_RE.test(cell)) continue;
      const email = normalizeEmail(cell);
      if (!email) {
        invalid += 1;
        continue;
      }
      if (seen.has(email)) {
        duplicates += 1;
        continue;
      }
      seen.add(email);
      const statusRaw = statusCol < row.length ? row[statusCol] : '';
      const verifyStatus = normalizeVerifyStatus(statusRaw);
      accounts.push({ email, verifyStatus });
      emails.push(email);
    }

    return { accounts, emails, empty, invalid, duplicates, totalRows: Math.max(0, rows.length - start) };
  }

  function rowsFromCsv(text) {
    const raw = String(text || '').replace(/^\uFEFF/, '');
    return raw
      .split(/\r?\n/)
      .map((line) => parseCsvLine(line).map((cell) => String(cell || '').trim()))
      .filter((row) => row.some((cell) => cell));
  }

  function u16(view, offset) {
    return view.getUint16(offset, true);
  }

  function u32(view, offset) {
    return view.getUint32(offset, true);
  }

  async function inflateWith(format, bytes) {
    const ds = new DecompressionStream(format);
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function inflateZipEntry(bytes) {
    try {
      return await inflateWith('deflate-raw', bytes);
    } catch {
      try {
        return await inflateWith('deflate', bytes);
      } catch (err) {
        const msg = String(err && err.message ? err.message : err || '');
        if (/failed to fetch|networkerror|decompression/i.test(msg)) {
          throw new Error('Could not decompress this .xlsx file. Re-save it as .xlsx in Excel and upload again.');
        }
        throw err;
      }
    }
  }

  function findEndOfCentralDirectory(view, buf) {
    // EOCD is at the end; comment can be up to 64KB.
    const maxBack = Math.min(buf.length - 22, 0xffff + 22);
    for (let i = buf.length - 22; i >= buf.length - 22 - maxBack && i >= 0; i -= 1) {
      if (u32(view, i) === 0x06054b50) return i;
    }
    return -1;
  }

  async function unzip(arrayBuffer) {
    const buf = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    if (buf.length < 30 || u32(view, 0) !== 0x04034b50) {
      throw new Error('This is not a valid .xlsx file.');
    }

    const eocd = findEndOfCentralDirectory(view, buf);
    if (eocd < 0) {
      throw new Error('Could not read this .xlsx archive. Re-save as .xlsx and try again.');
    }

    const totalEntries = u16(view, eocd + 10);
    let centralOffset = u32(view, eocd + 16);
    const files = {};

    for (let n = 0; n < totalEntries; n += 1) {
      if (centralOffset + 46 > buf.length || u32(view, centralOffset) !== 0x02014b50) {
        throw new Error('Excel .xlsx central directory is invalid.');
      }
      const method = u16(view, centralOffset + 10);
      const compSize = u32(view, centralOffset + 20);
      const nameLen = u16(view, centralOffset + 28);
      const extraLen = u16(view, centralOffset + 30);
      const commentLen = u16(view, centralOffset + 32);
      const localHeader = u32(view, centralOffset + 42);
      const nameBytes = buf.subarray(centralOffset + 46, centralOffset + 46 + nameLen);
      const name = new TextDecoder().decode(nameBytes);

      if (localHeader + 30 > buf.length || u32(view, localHeader) !== 0x04034b50) {
        throw new Error(`Missing data for ${name} in .xlsx.`);
      }
      const localNameLen = u16(view, localHeader + 26);
      const localExtraLen = u16(view, localHeader + 28);
      const dataStart = localHeader + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > buf.length) {
        throw new Error('Excel file looks truncated or corrupted.');
      }
      const data = buf.subarray(dataStart, dataEnd);
      if (method === 0) files[name] = data.slice();
      else if (method === 8) files[name] = await inflateZipEntry(data);
      else throw new Error(`Cannot read ${name} from this Excel file (compression ${method}).`);

      centralOffset += 46 + nameLen + extraLen + commentLen;
    }

    return files;
  }

  function localName(el) {
    return String(el.localName || el.tagName || '')
      .replace(/^.*:/, '')
      .toLowerCase();
  }

  function decodeXml(bytes) {
    return new TextDecoder('utf-8').decode(bytes);
  }

  function parseSharedStrings(xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const list = [];
    for (const si of doc.getElementsByTagName('*')) {
      if (localName(si) !== 'si') continue;
      const parts = [];
      for (const node of si.getElementsByTagName('*')) {
        if (localName(node) === 't') parts.push(node.textContent || '');
      }
      list.push(parts.join(''));
    }
    return list;
  }

  function colIndex(ref) {
    const letters = String(ref || '').match(/^[A-Za-z]+/)?.[0] || 'A';
    let n = 0;
    for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  function cellText(cell, shared) {
    const type = (cell.getAttribute('t') || '').toLowerCase();
    if (type === 'inlineStr' || type === 'inlinestr') {
      const parts = [];
      for (const node of cell.getElementsByTagName('*')) {
        if (localName(node) === 't') parts.push(node.textContent || '');
      }
      return parts.join('');
    }
    let value = '';
    for (const node of cell.children) {
      if (localName(node) === 'v') {
        value = node.textContent || '';
        break;
      }
    }
    if (type === 's') {
      const idx = Number(value);
      return Number.isInteger(idx) && shared[idx] != null ? String(shared[idx]) : '';
    }
    return value;
  }

  function rowsFromSheetXml(xml, shared) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const rows = [];
    for (const rowEl of doc.getElementsByTagName('*')) {
      if (localName(rowEl) !== 'row') continue;
      const cells = [];
      for (const cellEl of rowEl.children) {
        if (localName(cellEl) !== 'c') continue;
        const idx = colIndex(cellEl.getAttribute('r') || '');
        while (cells.length < idx) cells.push('');
        cells[idx] = String(cellText(cellEl, shared) || '').trim();
      }
      if (cells.some((cell) => cell)) rows.push(cells);
    }
    return rows;
  }

  function firstSheetPath(files) {
    const names = Object.keys(files).filter((name) => /^xl\/worksheets\/sheet[^/]+\.xml$/i.test(name));
    names.sort((a, b) => {
      const na = Number((a.match(/sheet(\d+)/i) || [])[1] || 0);
      const nb = Number((b.match(/sheet(\d+)/i) || [])[1] || 0);
      return na - nb || a.localeCompare(b);
    });
    return names[0] || '';
  }

  function looksLikeZip(bytes) {
    return bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  }

  async function rowsFromXlsx(arrayBuffer) {
    const files = await unzip(arrayBuffer);
    const sheetPath = firstSheetPath(files);
    if (!sheetPath || !files[sheetPath]) {
      throw new Error('This Excel file has no worksheet.');
    }
    const shared = files['xl/sharedStrings.xml']
      ? parseSharedStrings(decodeXml(files['xl/sharedStrings.xml']))
      : [];
    const rows = rowsFromSheetXml(decodeXml(files[sheetPath]), shared);
    if (!rows.length) throw new Error('The first sheet is empty.');
    return rows;
  }

  function isXlsxName(name) {
    return /\.xlsx$/i.test(String(name || ''));
  }

  function isLegacyXlsName(name) {
    return /\.xls$/i.test(String(name || '')) && !isXlsxName(name);
  }

  async function parseEmailListFile(file) {
    if (!file) throw new Error('No file selected.');
    const name = file.name ? file.name : '';
    if (isLegacyXlsName(name)) {
      throw new Error('Old .xls is not supported. Save as .xlsx (Excel Workbook) or .csv, then upload again.');
    }

    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const asXlsx =
      isXlsxName(name) ||
      /spreadsheetml|officedocument\.spreadsheetml/i.test(file.type || '') ||
      looksLikeZip(bytes);

    let rows;
    try {
      if (asXlsx) {
        if (!looksLikeZip(bytes)) {
          throw new Error('This file is not a real .xlsx. In Excel use File → Save As → Excel Workbook (.xlsx).');
        }
        rows = await rowsFromXlsx(buffer);
      } else if (/\.csv$/i.test(name) || /csv|text\/plain/i.test(file.type || '') || !name) {
        rows = rowsFromCsv(await file.text());
      } else {
        throw new Error('Upload a .xlsx or .csv list file.');
      }
    } catch (err) {
      const msg = String(err && err.message ? err.message : err || '');
      if (/failed to fetch/i.test(msg)) {
        throw new Error(
          'Could not read this .xlsx. Re-save it in Excel as .xlsx (or .csv) and upload again.'
        );
      }
      throw err instanceof Error ? err : new Error(msg || 'Could not read the list file.');
    }
    return collectFromRows(rows);
  }

  const BOUNCE_SYSTEM_RE =
    /mailer-daemon|postmaster|mail-daemon|noreply|no-reply|donotreply|do-not-reply/i;

  function isBounceSystemAddress(email) {
    const value = String(email || '').toLowerCase();
    if (!value) return true;
    if (BOUNCE_SYSTEM_RE.test(value)) return true;
    if (/@(mailer-daemon|google\.com|googlemail\.com)$/i.test(value)) return true;
    return false;
  }

  function normalizeBounceCapture(value) {
    let email = String(value || '')
      .trim()
      .toLowerCase()
      .replace(/^mailto:/i, '')
      .replace(/^[<\s("']+/, '')
      .replace(/[>\s)"',\.;:]+$/g, '');
    // Strip zero-width / bidi marks Gmail sometimes injects into copied text.
    email = email.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '');
    if (!email.includes('@')) return '';
    if (isBounceSystemAddress(email)) return '';
    if (isStrictEmail(email)) return email;
    // Looser accept for DSN captures that almost match.
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) return email.toLowerCase();
    return '';
  }

  function firstEmailIn(text) {
    const match = String(text || '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return match ? normalizeBounceCapture(match[0]) : '';
  }

  // Phrases that introduce the failed/delayed recipient (not the mailbox To:).
  const BOUNCE_TARGET_LINE_RES = [
    /failed permanently\s*:/i,
    /temporary problem delivering your message to/i,
    /delivering your message to/i,
    /could not be delivered to/i,
    /wasn'?t delivered to/i,
    /was not delivered to/i,
    /unable to deliver(?: your message)? to/i
  ];

  function extractBounceRecipients(text) {
    // Only the *failed/delayed* address after DSN target phrases.
    // Never treat the DSN To:/mailbox recipient as a bounce hit.
    const raw = String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '');
    const found = new Set();
    const add = (value) => {
      const email = normalizeBounceCapture(value);
      if (email) found.add(email);
    };

    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const re of BOUNCE_TARGET_LINE_RES) {
        if (!re.test(line)) continue;
        // Reset lastIndex for /g-less patterns; clone via match split.
        const after = line.split(re)[1] || '';
        let email = firstEmailIn(after);
        for (let j = 1; !email && j <= 6; j += 1) {
          const nextLine = lines[i + j] || '';
          // Stop if we hit another header-looking line without an address.
          if (/^(technical details|remote server|reporting-mta|arrival-date|final-recipient|original-recipient)\b/i.test(nextLine.trim()) && !firstEmailIn(nextLine)) {
            break;
          }
          email = firstEmailIn(nextLine);
        }
        if (email) add(email);
        break;
      }
    }
    if (found.size) return [...found].sort();

    const compact = [
      /Delivery to the following recipient failed permanently:\s*<?([^\s<>]+@[^\s<>]+)>?/gi,
      /failed permanently:\s*<?([^\s<>]+@[^\s<>]+)>?/gi,
      /temporary problem delivering your message to\s+<?([^\s<>]+@[^\s<>]+)>?/gi,
      /delivering your message to\s+<?([^\s<>]+@[^\s<>]+)>?/gi,
      /could not be delivered to\s+<?([^\s<>]+@[^\s<>]+)>?/gi,
      /wasn'?t delivered to\s+<?([^\s<>]+@[^\s<>]+)>?/gi,
      /was not delivered to\s+<?([^\s<>]+@[^\s<>]+)>?/gi,
      /Delivery incomplete[\s\S]{0,120}?to\s+<?([^\s<>]+@[^\s<>]+)>?/gi
    ];
    let match;
    for (const re of compact) {
      while ((match = re.exec(raw))) add(match[1]);
    }
    if (found.size) return [...found].sort();

    const headers = [
      /Final-Recipient:\s*(?:rfc822;)\s*([^\s<>]+@[^\s<>]+)/gi,
      /Original-Recipient:\s*(?:rfc822;)\s*([^\s<>]+@[^\s<>]+)/gi,
      /(?:X-Failed-Recipients|Failed[- ]Recipient):\s*([^\s<>]+@[^\s<>]+)/gi
    ];
    for (const re of headers) {
      while ((match = re.exec(raw))) add(match[1]);
    }

    return [...found].sort();
  }

  function isBounceMessageMeta({ from = '', subject = '', snippet = '' } = {}) {
    const blob = `${from} ${subject} ${snippet}`.toLowerCase();
    return (
      /mail delivery subsystem|mailer-daemon|postmaster|delivery status notification|delivery incomplete|undeliverable|returned mail|failure notice|delivery failure|delivery has failed|mail delivery failed|temporary problem delivering|could not be delivered/.test(
        blob
      ) || /mailer-daemon@|postmaster@/.test(blob)
    );
  }

  function crc32(bytes) {
    let c = ~0;
    for (let i = 0; i < bytes.length; i += 1) {
      c ^= bytes[i];
      for (let k = 0; k < 8; k += 1) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
    }
    return ~c >>> 0;
  }

  function encodeUtf8(text) {
    return new TextEncoder().encode(String(text || ''));
  }

  function concatBytes(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  function u16le(n) {
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, n, true);
    return buf;
  }

  function u32le(n) {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, n >>> 0, true);
    return buf;
  }

  function xmlEscape(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function colLetter(index) {
    let n = index + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function buildStoreZip(files) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    const entries = Object.keys(files).map((name) => ({
      name,
      data: files[name] instanceof Uint8Array ? files[name] : encodeUtf8(files[name])
    }));

    for (const entry of entries) {
      const nameBytes = encodeUtf8(entry.name);
      const crc = crc32(entry.data);
      const local = concatBytes([
        u32le(0x04034b50),
        u16le(20),
        u16le(0),
        u16le(0),
        u16le(0),
        u16le(0),
        u32le(crc),
        u32le(entry.data.length),
        u32le(entry.data.length),
        u16le(nameBytes.length),
        u16le(0),
        nameBytes,
        entry.data
      ]);
      localParts.push(local);
      centralParts.push(
        concatBytes([
          u32le(0x02014b50),
          u16le(20),
          u16le(20),
          u16le(0),
          u16le(0),
          u16le(0),
          u16le(0),
          u32le(crc),
          u32le(entry.data.length),
          u32le(entry.data.length),
          u16le(nameBytes.length),
          u16le(0),
          u16le(0),
          u16le(0),
          u16le(0),
          u32le(0),
          u32le(offset),
          nameBytes
        ])
      );
      offset += local.length;
    }

    const central = concatBytes(centralParts);
    const end = concatBytes([
      u32le(0x06054b50),
      u16le(0),
      u16le(0),
      u16le(entries.length),
      u16le(entries.length),
      u32le(central.length),
      u32le(offset),
      u16le(0)
    ]);
    return concatBytes([...localParts, central, end]);
  }

  function buildEmailStatusXlsx(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const sheetRows = [['email', 'status']];
    for (const row of list) {
      const email = normalizeEmail(row.email || row[0] || '');
      if (!email) continue;
      const status = String(row.status || row[1] || 'bounced').trim() || 'bounced';
      sheetRows.push([email, status]);
    }

    let sheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>';
    sheetRows.forEach((cells, rowIndex) => {
      sheetXml += `<row r="${rowIndex + 1}">`;
      cells.forEach((cell, colIndex) => {
        const ref = `${colLetter(colIndex)}${rowIndex + 1}`;
        sheetXml += `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(cell)}</t></is></c>`;
      });
      sheetXml += '</row>';
    });
    sheetXml += '</sheetData></worksheet>';

    const contentTypes =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>';

    const rels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>';

    const workbook =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="bounces" sheetId="1" r:id="rId1"/></sheets></workbook>';

    const workbookRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '</Relationships>';

    const bytes = buildStoreZip({
      '[Content_Types].xml': contentTypes,
      '_rels/.rels': rels,
      'xl/workbook.xml': workbook,
      'xl/_rels/workbook.xml.rels': workbookRels,
      'xl/worksheets/sheet1.xml': sheetXml
    });
    return new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
  }

  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  global.CVListSheet = {
    isStrictEmail,
    normalizeEmail,
    normalizeVerifyStatus,
    parseEmailListFile,
    extractBounceRecipients,
    isBounceMessageMeta,
    isBounceSystemAddress,
    buildEmailStatusXlsx,
    downloadBlob
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
