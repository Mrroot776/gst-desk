'use strict';

const STATE_NAMES = {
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
const DOCUMENT_TYPES = [
  'Invoices for outward supply', 'Invoices for inward supply from unregistered person', 'Revised Invoice',
  'Debit Note', 'Credit Note', 'Receipt Voucher', 'Payment Voucher', 'Refund Voucher',
  'Delivery Challan for job work', 'Delivery Challan for supply on approval',
  'Delivery Challan in case of liquid gas', 'Delivery Challan in cases other than by way of supply', 'Others',
];

const list = (value) => Array.isArray(value) ? value : [];
const text = (value) => value == null ? '' : String(value);
const amount = (value) => value == null || value === '' ? 0 : Number(value);
const state = (value) => {
  const code = text(value).trim().slice(0, 2);
  return STATE_NAMES[code] ? `${code}-${STATE_NAMES[code]}` : text(value);
};
const toIsoDate = (value) => {
  const raw = text(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const date = new Date(`${raw}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === raw) return raw;
    throw new Error(`Invalid GSTN date "${raw}"; expected a real calendar date`);
  }
  const match = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (!match) throw new Error(`Invalid GSTN date "${raw}"; expected DD-MM-YYYY`);
  const iso = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso)
    throw new Error(`Invalid GSTN date "${raw}"; expected a real DD-MM-YYYY date`);
  return iso;
};
const periodFromFp = (value) => {
  const raw = text(value).trim();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return raw;
  const match = raw.match(/^(0[1-9]|1[0-2])(\d{4})$/);
  if (!match) throw new Error(`Invalid GSTN period "${raw}"; expected MMYYYY`);
  return `${match[2]}-${match[1]}`;
};
const financialYear = (period) => {
  const [year, month] = periodFromFp(period).split('-').map(Number);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};
const diffPercent = (value) => {
  if (value == null || value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? String(number <= 1 ? number * 100 : number) : text(value);
};
const invoiceType = (value) => ({ R: 'Regular B2B', SEZWP: 'SEZWP', SEZWOP: 'SEZWOP', DE: 'DE' })[text(value).toUpperCase()] || text(value);
const itemFields = (detail = {}) => ({
  rate: amount(detail.rt), taxable_value: amount(detail.txval), igst: amount(detail.iamt),
  cgst: amount(detail.camt), sgst: amount(detail.samt), cess_amount: amount(detail.csamt),
  hsn: text(detail.hsn_sc), uqc: text(detail.uqc), quantity: detail.qty == null ? '' : amount(detail.qty),
});
const rowsForItems = (items) => {
  const rows = list(items).map((item) => item && item.itm_det ? item.itm_det : item);
  return rows.length ? rows : [{}];
};
const notes = (value) => Array.isArray(value) ? value.flatMap((item) => Array.isArray(item && item.nt) ? item.nt : [item]) : [];
const invoiceRows = (invoice, common) => rowsForItems(invoice && invoice.itms).map((detail) => ({ ...common, ...itemFields(detail) }));

function mapGstr1Json(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('GSTR-1 JSON must be an object');
  const entries = [];
  const warnings = [];
  const add = (section, data) => entries.push({ section, data });
  const walkInvoiceGroups = (groups, section, amendment = false, b2cl = false) => {
    for (const group of list(groups)) for (const invoice of list(group && group.inv)) {
      const common = {
        ...(amendment ? {
          original_invoice_no: text(invoice.oinum), original_invoice_date: toIsoDate(invoice.oidt),
          revised_invoice_no: text(invoice.inum), revised_invoice_date: toIsoDate(invoice.idt),
        } : {}),
        invoice_no: text(invoice.inum), invoice_date: toIsoDate(invoice.idt), invoice_value: amount(invoice.val),
        pos: state(invoice.pos || group.pos),
        ...(b2cl ? { original_pos: state(invoice.opos || group.opos || invoice.pos || group.pos) } : {}),
        applicable_tax_pct: diffPercent(invoice.diff_percent), ecom_gstin: text(invoice.etin),
      };
      for (const data of invoiceRows(invoice, common)) add(section, data);
    }
  };

  for (const group of list(json.b2b)) for (const invoice of list(group && group.inv)) {
    const common = {
      gstin: text(group.ctin).toUpperCase(), receiverName: text(invoice.receiver_name), invoiceNumber: text(invoice.inum),
      invoiceDate: toIsoDate(invoice.idt), invoiceValue: amount(invoice.val), placeOfSupply: state(invoice.pos),
      reverseCharge: text(invoice.rchrg || 'N'), applicableTaxRate: diffPercent(invoice.diff_percent),
      invoiceType: invoiceType(invoice.inv_typ || 'R'), ecommerceGstin: text(invoice.etin),
    };
    for (const detail of rowsForItems(invoice.itms)) add('b2b', {
      ...common, rate: amount(detail.rt), taxableValue: amount(detail.txval), igst: amount(detail.iamt),
      cgst: amount(detail.camt), sgst: amount(detail.samt), cess: amount(detail.csamt),
      hsn: text(detail.hsn_sc), uqc: text(detail.uqc), quantity: detail.qty == null ? '' : amount(detail.qty),
    });
  }
  walkInvoiceGroups(json.b2cl, 'b2cl', false, true);
  for (const row of list(json.b2cs)) add('b2cs', {
    supply_type: text(row.typ || 'OE'), pos: state(row.pos), applicable_tax_pct: diffPercent(row.diff_percent),
    rate: amount(row.rt), taxable_value: amount(row.txval), cess_amount: amount(row.csamt), ecom_gstin: text(row.etin),
    igst: amount(row.iamt), cgst: amount(row.camt), sgst: amount(row.samt),
  });

  for (const group of list(json.cdnr)) for (const note of list(group && group.nt)) {
    const common = {
      recipient_gstin: text(group.ctin).toUpperCase(), receiver_name: text(note.receiver_name), note_no: text(note.nt_num),
      note_date: toIsoDate(note.nt_dt), note_type: text(note.ntty), pos: state(note.pos),
      reverse_charge: text(note.rchrg || 'N'), note_supply_type: invoiceType(note.inv_typ || 'R'),
      note_value: amount(note.val), applicable_tax_pct: diffPercent(note.diff_percent),
    };
    for (const data of invoiceRows(note, common)) add('cdnr', data);
  }
  for (const note of notes(json.cdnur)) for (const data of invoiceRows(note, {
    ur_type: text(note.typ || note.ur_type), note_no: text(note.nt_num), note_date: toIsoDate(note.nt_dt),
    note_type: text(note.ntty), pos: state(note.pos), note_value: amount(note.val), applicable_tax_pct: diffPercent(note.diff_percent),
  })) add('cdnur', data);

  for (const group of list(json.exp)) for (const invoice of list(group && group.inv)) {
    for (const data of invoiceRows(invoice, {
      export_type: text(group.exp_typ || 'WOPAY'), invoice_no: text(invoice.inum), invoice_date: toIsoDate(invoice.idt),
      invoice_value: amount(invoice.val), port_code: text(invoice.sbpcode), shipping_bill_no: text(invoice.sbnum),
      shipping_bill_date: invoice.sbdt ? toIsoDate(invoice.sbdt) : '', applicable_tax_pct: diffPercent(invoice.diff_percent),
    })) add('exp', data);
  }
  for (const section of ['at', 'atadj']) for (const row of list(json[section])) {
    for (const detail of rowsForItems(row && row.itms)) add(section, {
      pos: state(row.pos), applicable_tax_pct: diffPercent(row.diff_percent), rate: amount(detail.rt),
      [section === 'at' ? 'gross_advance' : 'gross_advance_adj']: amount(section === 'at' ? detail.ad_amt : detail.ad_adj),
      cess_amount: amount(detail.csamt), igst: amount(detail.iamt), cgst: amount(detail.camt), sgst: amount(detail.samt),
    });
  }

  const exempt = json.nil || json.exemp;
  for (const row of list(exempt && (exempt.inv || exempt))) {
    const match = text(row.sply_ty).match(/^(INTER|INTRA)(B2B|B2C)$/i);
    const description = match
      ? `${match[1].toUpperCase() === 'INTER' ? 'Inter' : 'Intra'}-State Supplies to ${match[2].toUpperCase() === 'B2B' ? 'Registered' : 'Unregistered'} Persons`
      : text(row.description);
    add('exemp', { description, nil_rated: amount(row.nil_amt), exempted: amount(row.expt_amt), non_gst: amount(row.ngsup_amt) });
  }

  for (const group of list(json.b2ba)) for (const invoice of list(group && group.inv)) {
    const common = {
      recipient_gstin: text(group.ctin).toUpperCase(), receiver_name: text(invoice.receiver_name), invoice_no: text(invoice.inum),
      invoice_date: toIsoDate(invoice.idt), invoice_value: amount(invoice.val), pos: state(invoice.pos),
      reverse_charge: text(invoice.rchrg || 'N'), invoice_type: invoiceType(invoice.inv_typ || 'R'), ecom_gstin: text(invoice.etin),
      applicable_tax_pct: diffPercent(invoice.diff_percent), original_invoice_no: text(invoice.oinum),
      original_invoice_date: toIsoDate(invoice.oidt), revised_invoice_no: text(invoice.inum), revised_invoice_date: toIsoDate(invoice.idt),
    };
    for (const data of invoiceRows(invoice, common)) add('b2ba', data);
  }
  walkInvoiceGroups(json.b2cla, 'b2cla', true, true);
  for (const group of list(json.b2csa)) for (const detail of rowsForItems(group && group.itms)) {
    const originalMonth = periodFromFp(group.omon);
    add('b2csa', {
      supply_type: text(group.typ || 'OE'), financial_year: financialYear(originalMonth), original_month: originalMonth,
      original_pos: state(group.opos), revised_pos: state(group.pos), applicable_tax_pct: diffPercent(group.diff_percent),
      original_rate: amount(detail.rt), taxable_value: amount(detail.txval), cess_amount: amount(detail.csamt),
      ecom_gstin: text(group.etin), hsn: text(detail.hsn_sc), uqc: text(detail.uqc),
      quantity: detail.qty == null ? '' : amount(detail.qty), igst: amount(detail.iamt), cgst: amount(detail.camt), sgst: amount(detail.samt),
    });
  }
  for (const group of list(json.cdra)) for (const note of list(group && group.nt)) {
    const common = {
      recipient_gstin: text(group.ctin).toUpperCase(), note_no: text(note.nt_num), note_date: toIsoDate(note.nt_dt),
      note_type: text(note.ntty), pos: state(note.pos), reverse_charge: text(note.rchrg || 'N'),
      note_supply_type: invoiceType(note.inv_typ || 'R'), note_value: amount(note.val), applicable_tax_pct: diffPercent(note.diff_percent),
      original_note_no: text(note.ont_num), original_note_date: toIsoDate(note.ont_dt),
      revised_note_no: text(note.nt_num), revised_note_date: toIsoDate(note.nt_dt),
    };
    for (const data of invoiceRows(note, common)) add('cdra', data);
  }
  for (const note of notes(json.cdnura)) for (const data of invoiceRows(note, {
    ur_type: text(note.typ || note.ur_type), note_no: text(note.nt_num), note_date: toIsoDate(note.nt_dt),
    note_type: text(note.ntty), pos: state(note.pos), note_value: amount(note.val), applicable_tax_pct: diffPercent(note.diff_percent),
    original_note_no: text(note.ont_num), original_note_date: toIsoDate(note.ont_dt),
    revised_note_no: text(note.nt_num), revised_note_date: toIsoDate(note.nt_dt),
  })) add('cdnura', data);

  for (const group of list(json.expa)) for (const invoice of list(group && group.inv)) {
    for (const data of invoiceRows(invoice, {
      export_type: text(group.exp_typ || 'WOPAY'), invoice_no: text(invoice.inum), invoice_date: toIsoDate(invoice.idt),
      invoice_value: amount(invoice.val), port_code: text(invoice.sbpcode), shipping_bill_no: text(invoice.sbnum),
      shipping_bill_date: invoice.sbdt ? toIsoDate(invoice.sbdt) : '', applicable_tax_pct: diffPercent(invoice.diff_percent),
      original_invoice_no: text(invoice.oinum), original_invoice_date: toIsoDate(invoice.oidt),
      revised_invoice_no: text(invoice.inum), revised_invoice_date: toIsoDate(invoice.idt),
    })) add('expa', data);
  }
  for (const section of ['ata', 'atadja']) for (const row of list(json[section])) {
    const originalMonth = periodFromFp(row.omon);
    for (const detail of rowsForItems(row && row.itms)) add(section, {
      financial_year: financialYear(originalMonth), original_month: originalMonth, original_pos: state(row.pos),
      applicable_tax_pct: diffPercent(row.diff_percent), rate: amount(detail.rt),
      [section === 'ata' ? 'gross_advance' : 'gross_advance_adj']: amount(section === 'ata' ? detail.ad_amt : detail.ad_adj),
      cess_amount: amount(detail.csamt), igst: amount(detail.iamt), cgst: amount(detail.camt), sgst: amount(detail.samt),
    });
  }

  const ecoGroups = list(json.supeco || json.eco);
  for (const group of ecoGroups) for (const supply of list(group && (group.sup || group.supplies))) add('eco', {
    nature_of_supply: text(supply.nature_of_supply), eco_gstin: text(group.etin || group.eco_gstin).toUpperCase(),
    eco_name: text(supply.eco_name || group.eco_name), net_value: amount(supply.txval ?? supply.net_value),
    igst: amount(supply.iamt ?? supply.igst), cgst: amount(supply.camt ?? supply.cgst),
    sgst: amount(supply.samt ?? supply.sgst), cess_amount: amount(supply.csamt ?? supply.cess_amount),
  });
  const ecoAmendmentGroups = list(json.supecoa || json.ecoa);
  for (const group of ecoAmendmentGroups) for (const supply of list(group && (group.sup || group.supplies))) {
    const originalMonth = periodFromFp(group.omon);
    add('ecoa', {
      nature_of_supply: text(supply.nature_of_supply), financial_year: text(group.oyr || financialYear(originalMonth)),
      original_month: originalMonth, eco_gstin: text(group.etin || group.eco_gstin).toUpperCase(),
      eco_name: text(supply.eco_name || group.eco_name), net_value: amount(supply.txval ?? supply.net_value),
      igst: amount(supply.iamt ?? supply.igst), cgst: amount(supply.camt ?? supply.cgst),
      sgst: amount(supply.samt ?? supply.sgst), cess_amount: amount(supply.csamt ?? supply.cess_amount),
    });
  }
  if (ecoGroups.length || ecoAmendmentGroups.length)
    warnings.push('E-Commerce JSON is imported on a best-effort basis; verify operator, supply nature and amendment periods.');

  const hsn = json.hsn || {};
  for (const [category, rows] of [['B2B', hsn.hsn_b2b], ['B2C', hsn.hsn_b2c]]) for (const row of list(rows)) add('hsn', {
    category, hsn: text(row.hsn_sc), description: text(row.desc), uqc: text(row.uqc), total_quantity: amount(row.qty),
    rate: amount(row.rt), taxable_value: amount(row.txval), igst: amount(row.iamt), cgst: amount(row.camt),
    sgst: amount(row.samt), cess_amount: amount(row.csamt),
  });
  for (const detail of list(json.doc_issue && json.doc_issue.doc_det)) {
    const nature = DOCUMENT_TYPES[Number(detail.doc_num) - 1];
    for (const doc of list(detail.docs)) add('docs', {
      nature_of_document: nature || '', sr_no_from: text(doc.from), sr_no_to: text(doc.to),
      total_number: amount(doc.totnum), cancelled: amount(doc.cancel), net_issued: amount(doc.net_issue),
    });
  }
  if (entries.some((entry) => ['b2cla', 'b2csa', 'cdra', 'cdnura', 'expa', 'ata', 'atadja'].includes(entry.section)))
    warnings.push('Some amendment context is not present in every GSTN JSON variant; review original POS and amendment references after import.');
  if (entries.some((entry) => entry.data.note_type === 'R'))
    warnings.push('Refund Voucher (note type R) was imported; verify the portal classification before filing.');
  return { entries, warnings };
}

const DUPLICATE_FIELDS = {
  b2b: ['gstin', 'invoiceNumber', 'rate'], b2cl: ['invoice_no', 'rate'], b2cs: ['pos', 'rate', 'supply_type', 'ecom_gstin'],
  cdnr: ['recipient_gstin', 'note_no', 'rate'], cdnur: ['ur_type', 'note_no', 'rate'], exp: ['invoice_no', 'rate'],
  exemp: ['description'], eco: ['nature_of_supply', 'eco_gstin'], hsn: ['category', 'hsn', 'rate', 'uqc'],
  docs: ['nature_of_document', 'sr_no_from', 'sr_no_to'], b2ba: ['invoice_no', 'rate'], b2cla: ['invoice_no', 'rate'],
  b2csa: ['financial_year', 'original_month', 'original_pos', 'supply_type', 'original_rate', 'ecom_gstin'],
  cdra: ['recipient_gstin', 'note_no', 'rate'], cdnura: ['ur_type', 'note_no', 'rate'], expa: ['invoice_no', 'rate'],
  ecoa: ['nature_of_supply', 'eco_gstin', 'financial_year', 'original_month'],
};
function gstr1ImportKey(section, data) {
  const fields = DUPLICATE_FIELDS[section] || Object.keys(data || {}).sort();
  const values = fields.map((field) => {
    const value = data && data[field];
    return field.includes('rate') ? Number(value) : text(value).trim().toUpperCase();
  });
  if (values.some((value, index) => !fields[index].includes('rate') && !value)) return '';
  return JSON.stringify([section, ...values]);
}

module.exports = { mapGstr1Json, gstr1ImportKey, toIsoDate, periodFromFp };