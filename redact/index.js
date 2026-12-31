#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const yargs = require('yargs');
const { createWorker } = require('tesseract.js');
const sharp = require('sharp');

// Inspected values live in the OS temp folder (per user), not in the folder the
// command was run from, so `inspect` and `redact` can run in different folders
// and nothing is left behind in the user's working directory.
const STATE_FILE = path.join(
  os.tmpdir(),
  `yahdlp-inspect-${typeof process.getuid === 'function' ? process.getuid() : 'user'}.json`
);
const TESSDATA_CACHE = path.join(os.tmpdir(), 'yahdlp-tessdata');

const COLORS = {
  found: { r: 100, g: 100, b: 200, alpha: 1 },      // Light purple, opaque for found
  notFound: { r: 64, g: 64, b: 153, alpha: 0.7 },   // Darker purple, semi-transparent
  textBg: { r: 0, g: 0, b: 0, alpha: 0.7 }          // Text background
};

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// 8 or more digits, with optional + prefix and optional spaces, dots, dashes
// or brackets between them (so "+216 55 123 456" and "+4131313131315" both match).
const PHONE_RE = /\+?\d(?:[\s().-]?\d){7,}/g;

function findEmails(text) {
  return (String(text).match(EMAIL_RE) || []).map((value) => value.toLowerCase());
}

function findPhones(text) {
  return (String(text).match(PHONE_RE) || []).map((value) => value.trim());
}

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '');
}

function saveInspectedValues(values) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(values), { mode: 0o600 });
}

function getInspectedValues() {
  const empty = { EMAIL: [], PHONE: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return empty;
  }
  // Older versions stored a single string per type; accept both shapes.
  for (const type of ['EMAIL', 'PHONE']) {
    const value = raw[type];
    if (Array.isArray(value)) empty[type] = value.filter(Boolean);
    else if (typeof value === 'string' && value) empty[type] = [value];
  }
  return empty;
}

function inspectText(text, types = ['EMAIL', 'PHONE']) {
  const findings = [];
  const values = { EMAIL: [], PHONE: [] };

  for (const type of types) {
    if (type === 'EMAIL') {
      const matches = findEmails(text);
      if (matches.length > 0) {
        values.EMAIL = [...new Set(matches)];
        findings.push({ type, value: matches[0] });
      }
    } else if (type === 'PHONE') {
      const matches = findPhones(text);
      if (matches.length > 0) {
        const normalized = [...new Set(matches.map(normalizePhone))];
        values.PHONE = normalized;
        findings.push({ type, value: matches[0], normalized: normalized[0] });
      }
    }
  }

  saveInspectedValues(values);
  return findings;
}

function matchesInspectedValue(text, type) {
  const values = getInspectedValues();

  if (type === 'EMAIL') {
    if (values.EMAIL.length === 0) return false;
    return findEmails(text).some((value) => values.EMAIL.includes(value));
  }

  if (type === 'PHONE') {
    const targets = values.PHONE.map(normalizePhone).filter((value) => value.length >= 8);
    if (targets.length === 0) return false;
    const runs = findPhones(text).map(normalizePhone).filter((value) => value.length >= 8);
    return runs.some((run) => targets.some((target) => run === target || run.endsWith(target) || target.endsWith(run)));
  }

  return false;
}

function overlaySvg(width, height, hasMatch) {
  return Buffer.from(`
    <svg width="${width}" height="${height}">
      <style>
        .message-container {
          font-family: Arial;
          font-weight: bold;
        }
        .title {
          fill: white;
          font-size: 38px;
        }
        .subtitle {
          fill: white;
          font-size: 28px;
        }
      </style>
      <g class="message-container">
        ${hasMatch ? `
          <text x="50%" y="45%" class="title" text-anchor="middle">
            The asset has been thoroughly processed and redacted.
          </text>
          <text x="50%" y="55%" class="subtitle" text-anchor="middle">
            As an inclusion of PIIs are detected by yahSystems.
          </text>
        ` : `
          <text x="50%" y="50%" class="title" text-anchor="middle">
            Inspected PII not found in this asset
          </text>
        `}
      </g>
    </svg>
  `);
}

async function redactImage(inputPath, outputPath, types) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input image not found: ${inputPath}`);
  }
  const outputDir = path.dirname(path.resolve(outputPath));
  if (!fs.existsSync(outputDir)) {
    throw new Error(`Output folder not found: ${outputDir}`);
  }

  let worker;
  try {
    worker = await createWorker('eng', 1, { cachePath: TESSDATA_CACHE });
    const { data } = await worker.recognize(inputPath);

    let hasMatch = false;
    for (const type of types) {
      if (matchesInspectedValue(data.text || '', type)) {
        hasMatch = true;
        break;
      }
    }

    const image = sharp(inputPath);
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height) {
      throw new Error(`Could not read the image size of ${inputPath}`);
    }
    const colors = hasMatch ? COLORS.found : COLORS.notFound;

    await image
      .composite([
        {
          input: {
            create: {
              width: metadata.width,
              height: metadata.height,
              channels: 4,
              background: colors
            }
          },
          top: 0,
          left: 0
        },
        {
          input: overlaySvg(metadata.width, metadata.height, hasMatch),
          top: 0,
          left: 0
        }
      ])
      .toFile(outputPath);

    console.log(hasMatch ? 'Found and redacted PII' : 'No matching PII found');
    return hasMatch;
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        /* the worker is gone already; nothing to clean up */
      }
    }
  }
}

function collectTypes(argv) {
  const types = [];
  if (argv.email) types.push('EMAIL');
  if (argv.phone) types.push('PHONE');
  if (types.length === 0) types.push('EMAIL', 'PHONE');
  return types;
}

yargs
  .scriptName('yahdlp')
  .usage('\nUsage: $0 <command> [options]')
  .command('inspect', 'Inspect text for PII', {
    text: {
      alias: 't',
      describe: 'Text to inspect',
      demandOption: true
    },
    email: {
      alias: 'e',
      type: 'boolean',
      describe: 'Inspect for email'
    },
    phone: {
      alias: 'p',
      type: 'boolean',
      describe: 'Inspect for phone'
    }
  }, (argv) => {
    const findings = inspectText(String(argv.text), collectTypes(argv));
    console.log(JSON.stringify(findings, null, 2));
  })
  .command('redact <input> <output>', 'Redact PII from image', {
    email: {
      alias: 'e',
      type: 'boolean',
      describe: 'Redact email'
    },
    phone: {
      alias: 'p',
      type: 'boolean',
      describe: 'Redact phone'
    }
  }, async (argv) => {
    const inspected = getInspectedValues();
    if (inspected.EMAIL.length === 0 && inspected.PHONE.length === 0) {
      console.error('Please run inspect command first');
      process.exitCode = 1;
      return;
    }

    try {
      await redactImage(String(argv.input), String(argv.output), collectTypes(argv));
    } catch (error) {
      console.error('Error:', error && error.message ? error.message : error);
      process.exitCode = 1;
    }
  })
  .demandCommand()
  .help()
  .parse();
