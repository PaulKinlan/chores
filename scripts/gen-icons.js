#!/usr/bin/env node
/**
 * Generates crisp PNG icons (16, 32, 48, 128, and 512/icon.png) for the Chores extension
 * using sharp from a clean vector SVG emblem.
 */
import sharp from 'sharp';
import { resolve } from 'node:path';

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#6366f1"/>
      <stop offset="55%" stop-color="#4f46e5"/>
      <stop offset="100%" stop-color="#312e81"/>
    </linearGradient>
    <linearGradient id="spark" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#fef08a"/>
      <stop offset="100%" stop-color="#f59e0b"/>
    </linearGradient>
  </defs>
  <rect x="24" y="24" width="464" height="464" rx="116" fill="url(#bg)"/>
  <!-- Subtle inner highlight -->
  <rect x="34" y="34" width="444" height="444" rx="108" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="6"/>
  <!-- Circular repeat arc -->
  <path d="M 358 256 A 102 102 0 1 1 256 154" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="26" stroke-linecap="round"/>
  <!-- Crisp check mark -->
  <path d="M 184 264 L 236 316 L 340 202" fill="none" stroke="#ffffff" stroke-width="38" stroke-linecap="round" stroke-linejoin="round"/>
  <!-- Sparkle star -->
  <path d="M 366 110 L 378 142 L 410 154 L 378 166 L 366 198 L 354 166 L 322 154 L 354 142 Z" fill="url(#spark)"/>
</svg>`;

const sizes = [
  { file: 'icon-16.png', size: 16 },
  { file: 'icon-32.png', size: 32 },
  { file: 'icon-48.png', size: 48 },
  { file: 'icon-128.png', size: 128 },
  { file: 'icon.png', size: 128 },
];

const buf = Buffer.from(svg);
for (const { file, size } of sizes) {
  await sharp(buf).resize(size, size).png().toFile(resolve(file));
}

console.log(`Generated ${sizes.length} extension icons.`);
