// Renders public/icons/icon.svg into the PNG sizes the web app manifest needs.
// Uses sharp for ultra-fast, high-precision SVG rasterization without requiring Chromium.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/icons');
const svgStr = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');

// 1. icon-192.png (192x192)
await sharp(Buffer.from(svgStr))
  .resize(192, 192)
  .png()
  .toFile(path.join(dir, 'icon-192.png'));
console.log('wrote icon-192.png');

// 2. icon-512.png (512x512)
await sharp(Buffer.from(svgStr))
  .resize(512, 512)
  .png()
  .toFile(path.join(dir, 'icon-512.png'));
console.log('wrote icon-512.png');

// 3. maskable-512.png (512x512 with safe zone padding)
// Maskable icons need the background to bleed to 100% of the square (no squircle radius),
// with the focal graphic kept within the central 80% safe zone.
const maskableSvg = svgStr
  .replace('rx="116"', '')
  .replace(/<rect x="2" y="2"[^>]*\/>/, '')
  .replace(
    '<g id="feather"',
    '<g transform="translate(256, 256) scale(0.8) translate(-256, -256)"><g id="feather"'
  )
  .replace('</svg>', '</g></svg>');

await sharp(Buffer.from(maskableSvg))
  .resize(512, 512)
  .png()
  .toFile(path.join(dir, 'maskable-512.png'));
console.log('wrote maskable-512.png');
