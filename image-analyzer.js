#!/usr/bin/env node
/**
 * image-analyzer.js — Scan event image folders, analyze each image with an
 * Ollama vision model, and store structured results in SQLite.
 *
 * Usage:
 *   node image-analyzer.js                       # analyze all sites
 *   node image-analyzer.js --site-id=bday        # one site only
 *   node image-analyzer.js --force               # re-analyze cached images
 *   node image-analyzer.js --force --site-id=bday
 *
 * Expected folder layout:
 *   images/
 *     site-bday/
 *       photo1.jpg
 *       photo2.png
 *     site-prom/
 *       ...
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import heicConvert from 'heic-convert';
import ollama from 'ollama';
import cliProgress from 'cli-progress';
import * as db from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IMAGES_DIR = path.join(__dirname, 'images');
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif']);

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const FORCE_REANALYZE = args.includes('--force');
const SITE_ID_FILTER = getArg('--site-id');

function getArg(flag) {
  const withEq = args.find(a => a.startsWith(`${flag}=`));
  if (withEq) return withEq.split('=').slice(1).join('=');
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) return args[idx + 1];
  return null;
}

// ---------------------------------------------------------------------------
// Vision model selection
// ---------------------------------------------------------------------------

// Models listed in preference order — best/most accurate first.
// The first one found in your local Ollama instance wins.
const PREFERRED_VISION_MODELS = [
  'llama3.2-vision',
  'llama3.2-vision:11b',
  'llama3.2-vision:90b',
  'llava:34b',
  'llava:13b',
  'llava',
  'bakllava',
  'moondream',
];

async function selectVisionModel() {
  let modelList;
  try {
    const response = await ollama.list();
    modelList = response.models ?? [];
  } catch (err) {
    console.error('\n[error] Could not connect to Ollama. Is it running?');
    console.error('        Start it with: ollama serve');
    console.error(`        Details: ${err.message}\n`);
    process.exit(1);
  }

  // Build a set of available model names (including base names without tags)
  const available = new Map(modelList.map(m => [m.name, m.name]));
  for (const m of modelList) {
    const base = m.name.split(':')[0];
    if (!available.has(base)) available.set(base, m.name); // base → full name
  }

  for (const preferred of PREFERRED_VISION_MODELS) {
    const fullName = available.get(preferred) ?? available.get(preferred.split(':')[0]);
    if (fullName) return fullName;
  }

  const names = modelList.map(m => m.name).join(', ') || '(none installed)';
  console.error('\n[error] No supported vision model found in Ollama.');
  console.error('        Install one with:');
  console.error('          ollama pull llama3.2-vision');
  console.error('          ollama pull llava');
  console.error(`\n        Models currently available: ${names}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Vision prompt
// ---------------------------------------------------------------------------

const VISION_PROMPT = `Analyze this image for professional web design placement. Return ONLY a valid JSON object — no markdown fences, no explanation text, just raw JSON. Use exactly this structure:

{
  "visual_description": "",
  "subjects": [],
  "moment_type": "",
  "mood": "",
  "energy_level": "",
  "composition": "",
  "dominant_colors": [],
  "background": "",
  "people_count": 0,
  "is_group_shot": false,
  "focus_quality": "",
  "lighting": "",
  "recommended_placement": "",
  "placement_reasoning": "",
  "content_warnings": [],
  "design_notes": ""
}

Field definitions:
- visual_description: a detailed plain-language description of exactly what is visible in the image, as if describing it to someone who cannot see it. Include the main subjects, their positions and actions, notable details, the setting, and any visually striking elements that would influence where this image works best on a webpage
- subjects: array of main subjects, people, or objects visible
- moment_type: "candid" | "posed" | "detail" | "landscape" | "abstract"
- mood: emotional tone, e.g. "joyful", "intimate", "energetic", "celebratory"
- energy_level: "low" | "medium" | "high"
- composition: "centered" | "rule-of-thirds" | "symmetrical" | "dynamic"
- dominant_colors: 2-4 color descriptions, e.g. ["warm golden yellow", "deep navy", "#c0392b"]
- background: "clean" | "busy" | "blurred" | "outdoor" | "indoor"
- people_count: integer count of visible people; use -1 if truly unclear
- is_group_shot: true if 3 or more people are visible
- focus_quality: "sharp" | "soft" | "mixed"
- lighting: "natural" | "artificial" | "golden-hour" | "harsh" | "soft"
- recommended_placement: "hero" | "gallery" | "sidebar" | "detail" | "background" | "skip"
- placement_reasoning: one sentence explaining the placement recommendation
- content_warnings: list anything that may be inappropriate for a public website
- design_notes: freeform notes useful for a web designer working on an event site`;

// ---------------------------------------------------------------------------
// Image scanning
// ---------------------------------------------------------------------------

function getSiteFolders() {
  if (!fs.existsSync(IMAGES_DIR)) {
    console.error(`\n[error] Images directory not found: ${IMAGES_DIR}`);
    console.error('        Create it and add folders like: images/site-mybday/\n');
    process.exit(1);
  }

  const folders = fs
    .readdirSync(IMAGES_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name.startsWith('site-'))
    .map(d => ({
      siteId: d.name.replace(/^site-/, ''),
      folderPath: path.join(IMAGES_DIR, d.name),
    }))
    .filter(({ siteId }) => !SITE_ID_FILTER || siteId === SITE_ID_FILTER);

  return folders;
}

function getImagesInFolder(folderPath) {
  return fs
    .readdirSync(folderPath)
    .filter(f => IMAGE_EXTENSIONS.has(path.extname(f).toLowerCase()))
    .map(f => ({
      filename: f,
      filepath: path.join(folderPath, f),
    }));
}

// ---------------------------------------------------------------------------
// HEIC conversion helper
// ---------------------------------------------------------------------------

const HEIC_EXTENSIONS = new Set(['.heic', '.heif']);

/**
 * Returns a JPEG Buffer ready for sharp/Ollama.
 * For HEIC/HEIF files, decodes via heic-convert first.
 * For all other formats, reads the raw file bytes (sharp handles the rest).
 */
async function toJpegBuffer(filepath) {
  const ext = path.extname(filepath).toLowerCase();
  if (HEIC_EXTENSIONS.has(ext)) {
    const raw = await fs.promises.readFile(filepath);
    return Buffer.from(
      await heicConvert({ buffer: raw, format: 'JPEG', quality: 0.85 })
    );
  }
  // Non-HEIC: let sharp transcode (normalises PNGs, large WebPs, etc.)
  return sharp(filepath).jpeg({ quality: 85 }).toBuffer();
}

// ---------------------------------------------------------------------------
// Image metadata via sharp (dimensions, orientation, file size)
// ---------------------------------------------------------------------------

async function getImageMeta(filepath) {
  const ext = path.extname(filepath).toLowerCase();
  // For HEIC, sharp can't read metadata directly — convert first, then inspect
  const sharpInput = HEIC_EXTENSIONS.has(ext)
    ? await toJpegBuffer(filepath)
    : filepath;

  const [meta, stats] = await Promise.all([
    sharp(sharpInput).metadata(),
    fs.promises.stat(filepath),
  ]);

  const width = meta.width ?? null;
  const height = meta.height ?? null;
  const aspect_ratio =
    width && height ? parseFloat((width / height).toFixed(3)) : null;

  const orientation =
    !width || !height
      ? null
      : Math.abs(width - height) < width * 0.05
      ? 'square'
      : width > height
      ? 'landscape'
      : 'portrait';

  return {
    width,
    height,
    orientation,
    aspect_ratio,
    file_size_kb: parseFloat((stats.size / 1024).toFixed(1)),
  };
}

// ---------------------------------------------------------------------------
// Ollama vision call
// ---------------------------------------------------------------------------

async function analyzeWithOllama(model, filepath) {
  // Convert to JPEG before sending — vision models expect standard web formats.
  // HEIC/HEIF files are decoded by heic-convert; everything else goes through sharp.
  const jpegBuffer = await toJpegBuffer(filepath);
  const base64Image = jpegBuffer.toString('base64');

  const response = await ollama.generate({
    model,
    prompt: VISION_PROMPT,
    images: [base64Image],
    stream: false,
    options: {
      temperature: 0.1, // Low temperature for consistent structured output
    },
  });

  return response.response;
}

// ---------------------------------------------------------------------------
// JSON extraction — handles models that wrap output in markdown fences
// ---------------------------------------------------------------------------

function extractJson(rawText) {
  const text = rawText.trim();

  // 1. Try direct parse (ideal — model followed instructions perfectly)
  try {
    return JSON.parse(text);
  } catch {}

  // 2. Strip ```json ... ``` or ``` ... ``` fences
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }

  // 3. Extract the outermost { ... } block and try that
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(text.slice(firstBrace, lastBrace + 1));
    } catch {}
  }

  return null; // Couldn't parse — caller will store raw response in metadata
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log('\n=== Event Web Gen Image Analyzer ===\n');

  if (SITE_ID_FILTER) console.log(`  Site filter : ${SITE_ID_FILTER}`);
  if (FORCE_REANALYZE) console.log('  Mode        : --force (re-analyzing cached images)');
  console.log();

  // 1. Find the best available vision model
  process.stdout.write('Connecting to Ollama...');
  const model = await selectVisionModel();
  console.log(` model: ${model}`);

  // 2. Load already-analyzed filepaths so we can skip them
  const analyzedPaths = FORCE_REANALYZE ? new Set() : db.getAnalyzedFilepaths();

  // 3. Scan image folders and build work queue
  const siteFolders = getSiteFolders();

  if (siteFolders.length === 0) {
    const msg = SITE_ID_FILTER
      ? `No folder found matching: images/site-${SITE_ID_FILTER}/`
      : 'No site-{id} folders found in images/';
    console.error(`\n[error] ${msg}\n`);
    process.exit(1);
  }

  const allImages = [];
  for (const { siteId, folderPath } of siteFolders) {
    const imgs = getImagesInFolder(folderPath);
    for (const img of imgs) allImages.push({ siteId, ...img });
  }

  if (allImages.length === 0) {
    console.log('\nNo images found. Add .jpg/.png/.webp/.heic files to images/site-{id}/ folders.\n');
    process.exit(0);
  }

  const toProcess = allImages.filter(img => !analyzedPaths.has(img.filepath));
  const skipped = allImages.length - toProcess.length;

  console.log(`Found ${allImages.length} image(s) across ${siteFolders.length} site(s).`);
  if (skipped > 0) {
    console.log(`Skipping ${skipped} already-analyzed image(s). Use --force to re-analyze.`);
  }
  console.log(`Analyzing ${toProcess.length} image(s)...\n`);

  if (toProcess.length === 0) {
    printSummary({ total: allImages.length, analyzed: 0, skipped, errors: 0 });
    db.close();
    return;
  }

  // 4. Set up progress bar
  const bar = new cliProgress.SingleBar(
    {
      format: '  {bar} {percentage}% | {value}/{total} | {site}/{file}',
      barCompleteChar: '█',
      barIncompleteChar: '░',
      hideCursor: true,
      clearOnComplete: false,
    },
    cliProgress.Presets.shades_classic
  );

  bar.start(toProcess.length, 0, { site: '', file: '' });

  let analyzed = 0;
  let errors = 0;

  // 5. Process each image sequentially (Ollama is CPU/GPU bound — no benefit to parallelism)
  for (const { siteId, filename, filepath } of toProcess) {
    bar.update(analyzed, { site: siteId, file: filename });

    try {
      // Read image dimensions and file stats
      const meta = await getImageMeta(filepath);

      // Send to vision model, retrying up to 3 times if JSON can't be parsed
      const MAX_ATTEMPTS = 3;
      let description = null;
      let rawResponse;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        rawResponse = await analyzeWithOllama(model, filepath);
        description = extractJson(rawResponse);
        if (description) break;

        bar.stop();
        if (attempt < MAX_ATTEMPTS) {
          console.warn(`\n  [warn] ${siteId}/${filename}: Could not parse JSON (attempt ${attempt}/${MAX_ATTEMPTS}) — retrying...`);
        } else {
          console.warn(`\n  [warn] ${siteId}/${filename}: Could not parse JSON after ${MAX_ATTEMPTS} attempts — storing raw text in metadata`);
        }
        bar.start(toProcess.length, analyzed, { site: siteId, file: filename });
      }

      db.upsertAnalysis({
        site_id: siteId,
        filename,
        filepath,
        ...meta,
        description: description ?? {},
        // If parsing failed, stash the raw model output for manual inspection
        metadata: description ? {} : { raw_response: rawResponse },
      });

      analyzed++;
    } catch (err) {
      bar.stop();
      console.error(`\n  [error] ${siteId}/${filename}: ${err.message}`);
      bar.start(toProcess.length, analyzed, { site: siteId, file: filename });
      errors++;
    }

    bar.update(analyzed, { site: siteId, file: filename });
  }

  bar.stop();

  // 6. Final summary
  printSummary({ total: allImages.length, analyzed, skipped, errors });
  db.close();
}

function printSummary({ total, analyzed, skipped, errors }) {
  const line = '─'.repeat(34);
  console.log(`\n${line}`);
  console.log('  Summary');
  console.log(line);
  console.log(`  Total images : ${total}`);
  console.log(`  Analyzed     : ${analyzed}`);
  console.log(`  Skipped      : ${skipped}`);
  console.log(`  Errors       : ${errors}`);
  console.log(line);
  if (analyzed > 0) {
    console.log('\n  Results saved to images.db');
    console.log('  Run: npm run view\n');
  } else {
    console.log();
  }
}

main().catch(err => {
  console.error('\n[fatal]', err.message);
  process.exit(1);
});
