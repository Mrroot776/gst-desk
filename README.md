![GST Desk](GST%20Desk_%20Manage%2C%20Comply%2C%20Grow.png)

# GST Desk

Lightweight, self-hosted GST management tool built for Indian small businesses, freelancers, and accountants. The goal is simple: handle GST invoices, tax calculations, GSTIN checks, and GSTR-1 JSON import/export without needing a bloated enterprise ERP or a closed-source SaaS.

Everything runs locally, and the tax logic is open so you can audit how CGST/SGST/IGST numbers are calculated.

## Features

- **GST calculation** — CGST / SGST / IGST breakdown based on supply type and rates.
- **GSTR-1 JSON builder & importer** — generate and import GSTR-1 JSON files (`gst-backend/gstr1-json-builder.js`, `gst-backend/gstr1-json-import.js`).
- **GSTIN & portal verification helpers** — validation and portal-check utilities (`gst-backend/_portal-verify.mjs`).
- **Invoice extraction helper** — optional AI vision workflow for reading invoice data (`gst-backend/ai-vision.js`).
- **Local SQL backend** — Node.js server with a plain SQL schema (`gst-backend/schema.sql`).
- **Single-page local desk UI** — `gst-desk.html` + Windows batch launchers for quick startup.
- **Test scripts** — API and rule checks (`gst-backend/run-tests.mjs`, `gst-backend/test-api.js`).

## Project Structure

```text
.
├── gst-desk.html                  # Main local interface
├── Start GST Desk.bat             # Windows launcher
├── Start GST Desk (Network).bat   # LAN launcher
├── package.json
└── gst-backend/
    ├── server.js                  # Backend API server
    ├── schema.sql                 # Database schema
    ├── _portal-verify.mjs         # GSTIN / portal verification helpers
    ├── ai-vision.js               # Invoice vision helper
    ├── gstr1-json-builder.js      # GSTR-1 JSON export
    ├── gstr1-json-import.js       # GSTR-1 JSON import
    ├── run-tests.mjs              # Test runner
    ├── test-api.js                # API checks
    ├── .env.example               # Environment variable template
    └── public/                    # Static assets / served files
