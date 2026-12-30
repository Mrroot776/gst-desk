'use strict';

const STATE_CODES = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
  '97': 'Other Territory',
};
const DATE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOCUMENT_TYPES = [
  'Invoices for outward supply', 'Invoices for inward supply from unregistered person', 'Revised Invoice',
  'Debit Note', 'Credit Note', 'Receipt Voucher', 'Payment Voucher', 'Refund Voucher',
  'Delivery Challan for job work', 'Delivery Challan for supply on approval',
  'Delivery Challan in case of liquid gas', 'Delivery Challan in cases other than by way of supply', 'Others',
];

function fpFromPeriod(period) {
  const match = String(period || '').trim().match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!match) throw new Error('Filing period must be a valid YYYY-MM month');
  return match[2] + match[1];
}

function gstDate(value) {
  const text = String(value || '').trim();
  let year, month, day;
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) [, year, month, day] = match;
  else {
    match = text.match(/^(\d{1,2})[-/ ]([A-Za-z]{3,})[-/ ](\d{4})$/);
    if (!match) throw new Error('Date must be YYYY-MM-DD or DD-MMM-YYYY');
    day = match[1].padStart(2, '0');
    month = String(DATE_MONTHS.findIndex((name) => name.toLowerCase() === match[2].slice(0, 3).toLowerCase()) + 1).padStart(2, '0');
    year = match[3];
  }
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== `${year}-${month}-${day}`)
    throw new Error('Date is invalid');
  return `${day}-${month}-${year}`;
}

const round2 = (value) => Number(Number(value || 0).toFixed(2));
const num = (value) => Number(value || 0);
const posCode = (value) => String(value || '').trim().match(/^(\d{2})/)?.[1] || '';
const normalizeState = (value) => String(value || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z]+/g, ' ').trim();

function supplierStateCode(client) {
  const gstin = String(client && client.gstin || '').trim().toUpperCase();
  const gstinCode = gstin.slice(0, 2);
  if (/^[0-9A-Z]{15}$/.test(gstin) && STATE_CODES[gstinCode]) return gstinCode;
  const rawState = String(client && client.state || '').trim();
  const codeMatch = rawState.match(/^(\d{2})(?:\s*[-:]|\s|$)/);
  if (codeMatch && STATE_CODES[codeMatch[1]]) return codeMatch[1];
  const stateKey = normalizeState(rawState);
  const match = Object.entries(STATE_CODES).find(([, name]) => normalizeState(name) === stateKey);
  if (match) return match[0];
  throw new Error('Supplier GSTIN/State missing or invalid; cannot determine intra/inter-state supply.');
}

function invoiceTypeMap(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ');
  const map = {
    '': 'R', 'regular b2b': 'R', regular: 'R', r: 'R',
    sezwp: 'SEZWP', 'sez with payment': 'SEZWP', 'sez supplies with payment': 'SEZWP',
    sezwop: 'SEZWOP', 'sez without payment': 'SEZWOP', 'sez supplies without payment': 'SEZWOP',
    de: 'DE', 'deemed exp': 'DE', 'deemed export': 'DE', 'deemed exports': 'DE',
  };
  return map[key] || 'R';
}

const rchrg = (value) => String(value || '').trim().toUpperCase() === 'Y' ? 'Y' : 'N';
const splyType = (supplierCode, placeCode) => supplierCode === placeCode ? 'INTRA' : 'INTER';
const b2csType = (supplyType) => String(supplyType || '').trim().toUpperCase() === 'E' ? 'E' : 'OE';
const entriesFor = (entries, section) => (entries[section] || []).map((entry) => entry && entry.data ? entry.data : entry || {});
const first = (data, ...keys) => {
  for (const key of keys) if (data[key] !== undefined && data[key] !== null && data[key] !== '') return data[key];
  return '';
};
const gstValue = (data, ...keys) => round2(first(data, ...keys));

function taxDetail(data, supplierCode, place, { inter = false, zero = false, rateKeys = ['rate'], taxableKeys = ['taxable_value', 'taxableValue'] } = {}) {
  const rate = round2(first(data, ...rateKeys));
  const taxable = gstValue(data, ...taxableKeys);
  const cess = gstValue(data, 'cess_amount', 'cess');
  let igst = first(data, 'igst'), cgst = first(data, 'cgst'), sgst = first(data, 'sgst');
  if (zero) { igst = cgst = sgst = 0; }
  else if (igst === '' && cgst === '' && sgst === '') {
    const tax = round2(taxable * rate / 100);
    if (inter || splyType(supplierCode, posCode(place)) === 'INTER') {
      igst = tax; cgst = 0; sgst = 0;
    } else {
      igst = 0; cgst = round2(tax / 2); sgst = round2(tax - cgst);
    }
  }
  const detail = { rt: rate, txval: taxable, iamt: round2(igst), camt: round2(cgst), samt: round2(sgst), csamt: cess };
  const hsn = first(data, 'hsn_sc', 'hsn');
  const uqc = first(data, 'uqc');
  const quantity = first(data, 'quantity');
  if (hsn) detail.hsn_sc = String(hsn).toUpperCase();
  if (uqc) detail.uqc = String(uqc).toUpperCase();
  if (quantity !== '') detail.qty = round2(quantity);
  return detail;
}

function item(data, supplierCode, place, options) {
  return { num: 1, itm_det: taxDetail(data, supplierCode, place, options) };
}

function appendItem(items, data, supplierCode, place, options) {
  items.push({ num: items.length + 1, itm_det: taxDetail(data, supplierCode, place, options) });
}

function appendExportItem(items, data, zero = false) {
  const detail = taxDetail(data, '', '', { inter: true, zero });
  items.push({ txval: detail.txval, rt: detail.rt, iamt: detail.iamt, csamt: detail.csamt });
}

function groupedRows(rows, keyFor, makeGroup, append) {
  const groups = new Map();
  for (const data of rows) {
    const key = JSON.stringify(keyFor(data));
    if (!groups.has(key)) groups.set(key, makeGroup(data));
    append(groups.get(key), data);
  }
  return [...groups.values()];
}

function invoiceValue(data, fallbackItem) {
  const raw = first(data, 'invoice_value', 'invoiceValue');
  if (raw !== '') return round2(raw);
  const detail = fallbackItem.itm_det;
  return round2(detail.txval + detail.iamt + detail.camt + detail.samt + detail.csamt);
}

function b2bRows(rows, supplierCode) {
  const grouped = groupedRows(rows, (d) => [
    String(first(d, 'gstin', 'recipient_gstin')).toUpperCase(), first(d, 'invoiceNumber', 'invoice_no'),
    first(d, 'invoiceDate', 'invoice_date'), invoiceValue(d, item(d, supplierCode, first(d, 'placeOfSupply', 'pos'), { inter: invoiceTypeMap(d.invoiceType) !== 'R' })),
    posCode(first(d, 'placeOfSupply', 'pos')), rchrg(first(d, 'reverseCharge', 'reverse_charge')),
    invoiceTypeMap(first(d, 'invoiceType', 'invoice_type')), first(d, 'ecommerceGstin', 'ecom_gstin'),
  ], (d) => {
    const place = first(d, 'placeOfSupply', 'pos');
    const details = item(d, supplierCode, place, { inter: ['SEZWP', 'DE'].includes(invoiceTypeMap(first(d, 'invoiceType', 'invoice_type'))), zero: invoiceTypeMap(first(d, 'invoiceType', 'invoice_type')) === 'SEZWOP' });
    const inv = {
      inum: String(first(d, 'invoiceNumber', 'invoice_no')),
      idt: gstDate(first(d, 'invoiceDate', 'invoice_date')),
      val: invoiceValue(d, details), pos: posCode(place), rchrg: rchrg(first(d, 'reverseCharge', 'reverse_charge')),
      inv_typ: invoiceTypeMap(first(d, 'invoiceType', 'invoice_type')), itms: [],
    };
    const etin = first(d, 'ecommerceGstin', 'ecom_gstin');
    if (etin) inv.etin = String(etin).toUpperCase();
    const pct = first(d, 'applicableTaxRate', 'applicable_tax_pct');
    if (pct !== '') inv.diff_percent = round2(String(pct).replace('%', '')) / 100;
    return { ctin: String(first(d, 'gstin', 'recipient_gstin')).toUpperCase(), inv };
  }, (group, d) => {
    const place = first(d, 'placeOfSupply', 'pos');
    const type = invoiceTypeMap(first(d, 'invoiceType', 'invoice_type'));
    appendItem(group.inv.itms, d, supplierCode, place, { inter: ['SEZWP', 'DE'].includes(type), zero: type === 'SEZWOP' });
  });
  const recipients = new Map();
  for (const row of grouped) {
    if (!recipients.has(row.ctin)) recipients.set(row.ctin, { ctin: row.ctin, inv: [] });
    recipients.get(row.ctin).inv.push(row.inv);
  }
  return [...recipients.values()];
}

function invoiceGroups(rows, supplierCode, { amendment = false, b2cl = false, exportType = false } = {}) {
  const grouped = groupedRows(rows, (d) => [
    first(d, 'original_invoice_no'), first(d, 'original_invoice_date'),
    first(d, 'revised_invoice_no', 'invoice_no'), first(d, 'revised_invoice_date', 'invoice_date'), posCode(d.pos),
  ], (d) => {
    const place = first(d, 'pos');
    const details = item(d, supplierCode, place, { inter: b2cl || exportType });
    const invoice = {
      inum: String(first(d, 'revised_invoice_no', 'invoice_no')),
      idt: gstDate(first(d, 'revised_invoice_date', 'invoice_date')),
      val: invoiceValue(d, details), itms: [],
    };
    if (amendment) {
      invoice.oinum = String(first(d, 'original_invoice_no'));
      invoice.oidt = gstDate(first(d, 'original_invoice_date'));
    }
    if (b2cl) invoice.pos = posCode(place);
    const etin = first(d, 'ecom_gstin');
    if (etin) invoice.etin = String(etin).toUpperCase();
    if (exportType) {
      invoice.sbpcode = String(first(d, 'port_code'));
      invoice.sbnum = String(first(d, 'shipping_bill_no'));
      const shippingDate = first(d, 'shipping_bill_date');
      if (shippingDate) invoice.sbdt = gstDate(shippingDate);
    }
    const pct = first(d, 'applicable_tax_pct');
    if (pct !== '') invoice.diff_percent = round2(String(pct).replace('%', '')) / 100;
    return { pos: posCode(place), originalPos: posCode(first(d, 'original_pos')), invoice,
      expType: first(d, 'export_type') || 'WOPAY' };
  }, (group, d) => {
    const place = first(d, 'pos');
    if (exportType) appendExportItem(group.invoice.itms, d, (first(d, 'export_type') || 'WOPAY') === 'WOPAY');
    else appendItem(group.invoice.itms, d, supplierCode, place, { inter: b2cl || (amendment && b2cl) });
  });
  if (exportType) {
    return groupedRows(rows, (d) => [first(d, 'export_type')], (d) => ({
      exp_typ: first(d, 'export_type') || 'WOPAY', inv: [],
    }), (group, d) => {
      const match = grouped.find((row) => row.invoice.inum === String(first(d, 'invoice_no')) && row.invoice.idt === gstDate(first(d, 'invoice_date')));
      if (match && !group.inv.includes(match.invoice)) group.inv.push(match.invoice);
    });
  }
  if (b2cl) return groupedRows(grouped, (row) => amendment ? [row.pos, row.originalPos] : [row.pos], (row) => ({
    pos: row.pos, ...(amendment ? { opos: row.originalPos } : {}), inv: [],
  }), (group, row) => group.inv.push(row.invoice));
  return grouped;
}

function noteRows(rows, supplierCode, registered, amendment = false) {
  const grouped = groupedRows(rows, (d) => [
    registered ? String(first(d, 'recipient_gstin')).toUpperCase() : first(d, 'ur_type'),
    first(d, 'note_no'), first(d, 'note_date'), first(d, 'note_type'), first(d, 'pos'),
  ], (d) => {
    const place = first(d, 'pos');
    const note = {
      ntty: first(d, 'note_type'), nt_num: String(first(d, 'revised_note_no', 'note_no')),
      nt_dt: gstDate(first(d, 'revised_note_date', 'note_date')),
      val: gstValue(d, 'note_value'), pos: posCode(place), itms: [],
    };
    if (registered) {
      note.rchrg = rchrg(first(d, 'reverse_charge'));
      note.inv_typ = invoiceTypeMap(first(d, 'note_supply_type'));
    } else note.typ = String(first(d, 'ur_type'));
    if (amendment) {
      note.ont_num = String(first(d, 'original_note_no'));
      note.ont_dt = gstDate(first(d, 'original_note_date'));
    }
    return { key: registered ? String(first(d, 'recipient_gstin')).toUpperCase() : String(first(d, 'ur_type')), note };
  }, (group, d) => {
    const zero = first(d, 'ur_type') === 'EXPWOP' || (registered && invoiceTypeMap(first(d, 'note_supply_type')) === 'SEZWOP');
    appendItem(group.note.itms, d, supplierCode, first(d, 'pos'), { zero });
  });
  const result = new Map();
  for (const row of grouped) {
    if (!result.has(row.key)) result.set(row.key, registered ? { ctin: row.key, nt: [] } : { nt: [] });
    result.get(row.key).nt.push(row.note);
  }
  if (!registered) return grouped.map((row) => row.note);
  return [...result.values()];
}

function advanceRows(rows, supplierCode, adjustment = false, amendment = false) {
  return rows.map((d) => {
    const place = first(d, amendment ? 'original_pos' : 'pos');
    const details = taxDetail(d, supplierCode, place, { rateKeys: ['rate'], taxableKeys: [adjustment ? 'gross_advance_adj' : 'gross_advance'] });
    const row = {
      pos: posCode(place), sply_ty: splyType(supplierCode, posCode(place)),
      itms: [{
        rt: details.rt, [adjustment ? 'ad_adj' : 'ad_amt']: details.txval,
        iamt: details.iamt, camt: details.camt, samt: details.samt, csamt: details.csamt,
      }],
    };
    if (amendment) row.omon = fpFromPeriod(first(d, 'original_month'));
    return row;
  });
}

function buildGstr1Json(filing, client, entriesBySection) {
  const result = {
    gstin: String(client && client.gstin || '').trim().toUpperCase(),
    fp: fpFromPeriod(filing && filing.period),
    version: 'GST3.2.1',
  };
  const rows = (section) => entriesFor(entriesBySection || {}, section);
  const outwardStateSections = ['b2b', 'b2cl', 'b2cs', 'cdnr', 'cdnur', 'exp', 'at', 'atadj', 'b2ba', 'b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja'];
  const stateCode = outwardStateSections.some((section) => rows(section).length) ? supplierStateCode(client) : '';

  if (rows('b2b').length) result.b2b = b2bRows(rows('b2b'), stateCode);
  if (rows('b2cl').length) result.b2cl = invoiceGroups(rows('b2cl'), stateCode, { b2cl: true });
  if (rows('b2cs').length) {
    const groups = groupedRows(rows('b2cs'), (d) => [b2csType(d.supply_type), posCode(d.pos), round2(d.rate), String(first(d, 'ecom_gstin')).toUpperCase()], (d) => {
      const place = posCode(d.pos);
      return { sply_ty: splyType(stateCode, place), pos: place, typ: b2csType(d.supply_type), rt: round2(d.rate), txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0,
        ...(first(d, 'ecom_gstin') ? { etin: String(first(d, 'ecom_gstin')).toUpperCase() } : {}) };
    }, (group, d) => {
      const detail = taxDetail(d, stateCode, d.pos);
      for (const key of ['txval', 'iamt', 'camt', 'samt', 'csamt']) group[key] = round2(group[key] + detail[key]);
      const pct = first(d, 'applicable_tax_pct');
      if (pct !== '') group.diff_percent = round2(String(pct).replace('%', '')) / 100;
    });
    result.b2cs = groups;
  }
  if (rows('cdnr').length) result.cdnr = noteRows(rows('cdnr'), stateCode, true);
  if (rows('cdnur').length) result.cdnur = noteRows(rows('cdnur'), stateCode, false);
  if (rows('exp').length) result.exp = invoiceGroups(rows('exp'), stateCode, { exportType: true });
  if (rows('at').length) result.at = advanceRows(rows('at'), stateCode);
  if (rows('atadj').length) result.atadj = advanceRows(rows('atadj'), stateCode, true);

  if (rows('exemp').length) {
    const groups = new Map();
    for (const d of rows('exemp')) {
      const description = String(first(d, 'description'));
      const match = description.match(/^(Inter|Intra)-State Supplies to (Registered|Unregistered) Persons$/i);
      if (!match) continue;
      const supply = match[1].toLowerCase() === 'inter' ? 'INTER' : 'INTRA';
      const party = match[2].toLowerCase() === 'registered' ? 'B2B' : 'B2C';
      const key = supply + party;
      if (!groups.has(key)) groups.set(key, { sply_ty: key, expt_amt: 0, nil_amt: 0, ngsup_amt: 0 });
      const group = groups.get(key);
      group.expt_amt = round2(group.expt_amt + num(d.exempted));
      group.nil_amt = round2(group.nil_amt + num(d.nil_rated));
      group.ngsup_amt = round2(group.ngsup_amt + num(d.non_gst));
    }
    result.nil = { inv: [...groups.values()] };
  }

  if (rows('b2ba').length) {
    const groups = groupedRows(rows('b2ba'), (d) => [String(first(d, 'recipient_gstin')).toUpperCase(), first(d, 'original_invoice_no'), first(d, 'original_invoice_date'), first(d, 'invoice_no'), first(d, 'invoice_date')], (d) => {
      const place = first(d, 'pos'), type = invoiceTypeMap(d.invoice_type);
      const inv = { oinum: String(first(d, 'original_invoice_no')), oidt: gstDate(first(d, 'original_invoice_date')),
        inum: String(first(d, 'revised_invoice_no', 'invoice_no')), idt: gstDate(first(d, 'revised_invoice_date', 'invoice_date')), val: gstValue(d, 'invoice_value'),
        pos: posCode(place), rchrg: rchrg(d.reverse_charge), inv_typ: type, itms: [] };
      if (first(d, 'ecom_gstin')) inv.etin = String(d.ecom_gstin).toUpperCase();
      return { ctin: String(first(d, 'recipient_gstin')).toUpperCase(), inv };
    }, (group, d) => appendItem(group.inv.itms, d, stateCode, d.pos, { inter: ['SEZWP', 'DE'].includes(invoiceTypeMap(d.invoice_type)), zero: invoiceTypeMap(d.invoice_type) === 'SEZWOP' }));
    const resultGroups = new Map();
    for (const row of groups) {
      if (!resultGroups.has(row.ctin)) resultGroups.set(row.ctin, { ctin: row.ctin, inv: [] });
      resultGroups.get(row.ctin).inv.push(row.inv);
    }
    result.b2ba = [...resultGroups.values()];
  }
  if (rows('b2cla').length) result.b2cla = invoiceGroups(rows('b2cla'), stateCode, { amendment: true, b2cl: true });
  if (rows('b2csa').length) {
    result.b2csa = groupedRows(rows('b2csa'), (d) => [d.original_month, posCode(d.original_pos), posCode(d.revised_pos),
      b2csType(d.supply_type), String(first(d, 'ecom_gstin')).toUpperCase()], (d) => {
      const place = posCode(d.revised_pos);
      const group = { omon: fpFromPeriod(d.original_month), opos: posCode(d.original_pos),
        sply_ty: splyType(stateCode, place), typ: b2csType(d.supply_type), pos: place, itms: [] };
      if (first(d, 'ecom_gstin')) group.etin = String(d.ecom_gstin).toUpperCase();
      return group;
    }, (group, d) => {
      const details = taxDetail(d, stateCode, d.revised_pos, { rateKeys: ['original_rate'] });
      group.itms.push({ rt: details.rt, txval: details.txval, iamt: details.iamt,
        camt: details.camt, samt: details.samt, csamt: details.csamt });
      const pct = first(d, 'applicable_tax_pct');
      if (pct !== '') group.diff_percent = round2(String(pct).replace('%', '')) / 100;
    });
  }
  if (rows('cdra').length) result.cdra = noteRows(rows('cdra'), stateCode, true, true);
  if (rows('cdnura').length) result.cdnura = noteRows(rows('cdnura'), stateCode, false, true);
  if (rows('expa').length) result.expa = invoiceGroups(rows('expa'), stateCode, { amendment: true, exportType: true });
  if (rows('ata').length) result.ata = advanceRows(rows('ata'), stateCode, false, true);
  if (rows('atadja').length) result.atadja = advanceRows(rows('atadja'), stateCode, true, true);

  if (rows('eco').length) {
    result.supeco = groupedRows(rows('eco'), (d) => [String(first(d, 'eco_gstin')).toUpperCase()], (d) => ({
      etin: String(first(d, 'eco_gstin')).toUpperCase(), sup: [],
    }), (group, d) => group.sup.push({
      nature_of_supply: d.nature_of_supply, eco_name: String(first(d, 'eco_name')),
      txval: gstValue(d, 'net_value'), iamt: gstValue(d, 'igst'), camt: gstValue(d, 'cgst'),
      samt: gstValue(d, 'sgst'), csamt: gstValue(d, 'cess_amount'),
    }));
  }
  if (rows('ecoa').length) {
    result.supecoa = groupedRows(rows('ecoa'), (d) => [String(first(d, 'eco_gstin')).toUpperCase(), d.financial_year, d.original_month], (d) => ({
      etin: String(first(d, 'eco_gstin')).toUpperCase(), oyr: String(first(d, 'financial_year')),
      omon: fpFromPeriod(d.original_month), sup: [],
    }), (group, d) => group.sup.push({
      nature_of_supply: d.nature_of_supply, eco_name: String(first(d, 'eco_name')),
      txval: gstValue(d, 'net_value'), iamt: gstValue(d, 'igst'), camt: gstValue(d, 'cgst'),
      samt: gstValue(d, 'sgst'), csamt: gstValue(d, 'cess_amount'),
    }));
  }

  if (rows('hsn').length) {
    result.hsn = { hsn_b2b: [], hsn_b2c: [] };
    for (const [category, section] of [['B2B', 'hsn_b2b'], ['B2C', 'hsn_b2c']]) {
      result.hsn[section] = rows('hsn').filter((d) => String(d.category || '').toUpperCase() === category).map((d, index) => ({
        hsn_sc: String(first(d, 'hsn')).toUpperCase(), num: index + 1,
        desc: String(first(d, 'description')).slice(0, 30), uqc: String(first(d, 'uqc')) || 'OTH',
        qty: String(first(d, 'hsn')).startsWith('99') ? 0 : round2(first(d, 'total_quantity', 'quantity')),
        rt: round2(d.rate), txval: gstValue(d, 'taxable_value'),
        val: round2(num(d.taxable_value) + num(d.igst) + num(d.cgst) + num(d.sgst) + num(d.cess_amount)),
        iamt: gstValue(d, 'igst'), camt: gstValue(d, 'cgst'), samt: gstValue(d, 'sgst'), csamt: gstValue(d, 'cess_amount'),
      }));
    }
  }
  if (rows('docs').length) result.doc_issue = { doc_det: groupedRows(rows('docs'), (d) => [d.nature_of_document], (d) => ({
    doc_num: DOCUMENT_TYPES.indexOf(d.nature_of_document) + 1, docs: [],
  }), (group, d) => group.docs.push({ num: group.docs.length + 1, from: String(d.sr_no_from), to: String(d.sr_no_to),
    totnum: num(d.total_number), cancel: num(d.cancelled), net_issue: num(d.net_issued) })) };

  return result;
}

module.exports = {
  fpFromPeriod, gstDate, round2, num, posCode, supplierStateCode, invoiceTypeMap,
  rchrg, splyType, b2csType, buildGstr1Json,
};