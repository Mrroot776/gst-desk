'use strict';

const INVOICE_PROMPT = `You are a GST invoice extraction engine for Indian GST compliance. Extract EXACTLY one invoice from the image/document. Return ONLY a JSON object with these keys (use empty string or 0 when not present; never invent values):
gstin (recipient/supplier GSTIN as printed, 15 chars uppercase),
party_name,
invoice_no,
invoice_date (convert to YYYY-MM-DD; if DD-MM or DD-MMM-YYYY convert carefully; if ambiguous keep as printed and add note),
taxable_value (number),
rate (total GST rate number e.g. 18),
igst, cgst, sgst, cess (numbers),
invoice_value (number total),
hsn, uqc, quantity,
pos (place of supply as printed / state name / code),
doc_type ('Invoice'|'Credit Note'|'Debit Note'),
reverse_charge ('Y'|'N'|''),
itc_eligible (true|false|null),
confidence_notes (short array of strings noting anything unclear — e.g. 'GSTIN partially blurred','date format ambiguous','total vs taxable unclear')
Rules: numbers numeric only (no commas/₹), do not compute taxes you cannot see unless rate+taxable are clear and taxes are absent — then compute and note it. Do not guess GSTIN; if unreadable leave empty and note it.`;

const FIELD_DEFAULTS = {
  gstin: '', party_name: '', invoice_no: '', invoice_date: '', taxable_value: '', rate: '',
  igst: '', cgst: '', sgst: '', cess: '', invoice_value: '', hsn: '', uqc: '', quantity: '',
  pos: '', doc_type: '', reverse_charge: '', itc_eligible: null, confidence_notes: [],
};
const NUMERIC_FIELDS = new Set(['taxable_value', 'rate', 'igst', 'cgst', 'sgst', 'cess', 'invoice_value', 'quantity']);

function moduleError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function jsonFromText(value) {
  const raw = String(value || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = raw.indexOf('{');
  if (start < 0) throw moduleError('The vision provider did not return invoice JSON.', 'AI_JSON_PARSE');
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < raw.length; index++) {
    const char = raw[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      try {
        const parsed = JSON.parse(raw.slice(start, index + 1));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) break;
        return parsed;
      } catch { break; }
    }
  }
  const error = moduleError('Could not read invoice fields from the provider response.', 'AI_JSON_PARSE');
  error.rawSnippet = raw.slice(0, 1000);
  throw error;
}

function numericValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value ?? '').replace(/[₹,\s]/g, '').trim();
  if (!text) return '';
  const number = Number(text);
  return Number.isFinite(number) ? number : String(value).trim();
}

function normalizeFields(source) {
  const fields = {};
  for (const [key, fallback] of Object.entries(FIELD_DEFAULTS)) {
    const value = source[key] === undefined || source[key] === null ? fallback : source[key];
    if (NUMERIC_FIELDS.has(key)) fields[key] = numericValue(value);
    else if (key === 'itc_eligible') {
      if (value === null || value === '') fields[key] = null;
      else if (typeof value === 'boolean') fields[key] = value;
      else if (['true', 'yes', 'y', '1'].includes(String(value).trim().toLowerCase())) fields[key] = true;
      else if (['false', 'no', 'n', '0'].includes(String(value).trim().toLowerCase())) fields[key] = false;
      else fields[key] = null;
    } else if (key === 'confidence_notes') {
      fields[key] = (Array.isArray(value) ? value : value ? [value] : []).map((note) => String(note).trim().slice(0, 300)).filter(Boolean).slice(0, 20);
    } else fields[key] = String(value ?? '').trim().slice(0, 500);
  }
  fields.gstin = fields.gstin.toUpperCase();
  fields.uqc = fields.uqc.toUpperCase();
  fields.reverse_charge = fields.reverse_charge.toUpperCase();
  return fields;
}

function responseText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => typeof part === 'string' ? part : part?.text || '').join('\n');
  return '';
}

async function postJson(url, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    let response;
    try { response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal }); }
    catch (error) {
      if (error.name === 'AbortError') throw moduleError('Vision provider request timed out after 45 seconds.', 'AI_PROVIDER_ERROR');
      throw moduleError('Could not connect to the configured vision provider.', 'AI_PROVIDER_ERROR');
    }
    let payload;
    try { payload = await response.json(); }
    catch { throw moduleError(`Vision provider returned an unreadable response (HTTP ${response.status}).`, 'AI_PROVIDER_ERROR'); }
    if (!response.ok) {
      const error = moduleError(`Vision provider returned HTTP ${response.status}. Check the provider, model, API key, and account quota.`, 'AI_PROVIDER_ERROR');
      error.httpStatus = response.status;
      error.providerMessage = String(payload?.error?.message || payload?.message || '').slice(0, 500);
      throw error;
    }
    return payload;
  } finally { clearTimeout(timer); }
}

function contentFromOpenAI(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return responseText(content.map((part) => part?.text || ''));
  if (content && typeof content === 'object') return JSON.stringify(content);
  return '';
}

async function openAICompletion({ config, dataUrl, prompt }) {
  const provider = String(config.provider || 'openai').toLowerCase();
  const baseUrl = String(config.baseUrl || (provider === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')).trim().replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` };
  const body = {
    model: config.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] }],
    temperature: 0,
    response_format: { type: 'json_object' },
  };
  let payload;
  try { payload = await postJson(endpoint, headers, body); }
  catch (error) {
    if (error.httpStatus !== 400 || !/json|response.?format|unsupported|unrecognized/i.test(error.providerMessage || '')) throw error;
    delete body.response_format;
    payload = await postJson(endpoint, headers, body);
  }
  return contentFromOpenAI(payload);
}

async function geminiCompletion({ config, base64, mimeType, prompt }) {
  const model = encodeURIComponent(config.model);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
  const payload = await postJson(url, { 'Content-Type': 'application/json' }, {
    contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType, data: base64 } }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  });
  return responseText(payload?.candidates?.[0]?.content?.parts);
}

async function anthropicCompletion({ config, base64, mimeType, prompt }) {
  const payload = await postJson('https://api.anthropic.com/v1/messages', {
    'Content-Type': 'application/json', 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01',
  }, {
    model: config.model, max_tokens: 1500, temperature: 0,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } },
      { type: 'text', text: prompt },
    ] }],
  });
  return responseText(payload?.content);
}

async function extractInvoiceFromFile({ buffer, mimeType, filename, intakeType, clientState, config }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw moduleError('An invoice image is required.', 'AI_INPUT_ERROR');
  const validMimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
  if (!validMimeTypes.has(String(mimeType || '').toLowerCase()))
    throw moduleError('Vision extraction accepts PNG, JPEG, or WebP images only. Convert PDFs to an image first.', 'AI_INPUT_ERROR');
  if (!config || !config.apiKey || !config.model) throw moduleError('Vision provider configuration is incomplete.', 'AI_CONFIG_ERROR');
  const provider = String(config.provider || '').toLowerCase();
  if (!['openai', 'openai_compatible', 'openrouter', 'gemini', 'anthropic'].includes(provider))
    throw moduleError('The configured vision provider is not supported.', 'AI_CONFIG_ERROR');

  const base64 = buffer.toString('base64');
  const dataUrl = `data:${mimeType};base64,${base64}`;
  const prompt = `${INVOICE_PROMPT}\nDocument type requested: ${intakeType === 'purchase' ? 'purchase invoice (extract supplier details)' : 'sales invoice (extract recipient/buyer details)'}.\nClient/supplier state context: ${clientState || 'not provided'}.`;
  let rawText;
  if (provider === 'gemini') rawText = await geminiCompletion({ config, base64, mimeType, prompt });
  else if (provider === 'anthropic') rawText = await anthropicCompletion({ config, base64, mimeType, prompt });
  else rawText = await openAICompletion({ config, dataUrl, prompt });
  const parsed = jsonFromText(rawText);
  const fields = normalizeFields(parsed);
  return { fields, rawText: String(rawText || '').slice(0, 12000), notes: fields.confidence_notes, provider, model: config.model, usage: null };
}

module.exports = { extractInvoiceFromFile, jsonFromText, normalizeFields, INVOICE_PROMPT };