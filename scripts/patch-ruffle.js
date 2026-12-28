// Patches @ruffle-rs/ruffle to completely disable the hardware acceleration warning modal.
// In container environments (e.g. headless Chromium or software WebGL/CPU rendering),
// Ruffle detects 'Adapter Device Type: Cpu' and shows a persistent warning modal.
// This patch completely neutralizes the modal at the source.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export function patchRuffle(ruffleDir) {
  if (!ruffleDir) {
    const require = createRequire(import.meta.url);
    try {
      ruffleDir = path.dirname(require.resolve('@ruffle-rs/ruffle'));
    } catch {
      return false;
    }
  }

  const ruffleJs = path.join(ruffleDir, 'ruffle.js');
  if (!fs.existsSync(ruffleJs)) return false;

  let content = fs.readFileSync(ruffleJs, 'utf8');
  let modified = false;

  // 1. Neutralize openHardwareAccelerationModal()
  const targetFn = 'openHardwareAccelerationModal(){this.hardwareAccelerationModal.classList.remove("hidden")}';
  const dummyFn = 'openHardwareAccelerationModal(){}';
  if (content.includes(targetFn)) {
    content = content.replace(targetFn, dummyFn);
    modified = true;
  }

  // 2. Prevent attaching the mouseover listener that triggers the modal
  const targetListener = 'this.rendererDebugInfo.includes("Adapter Device Type: Cpu")&&this.container.addEventListener("mouseover",this.openHardwareAccelerationModal.bind(this),{once:!0})';
  const dummyListener = 'void 0';
  if (content.includes(targetListener)) {
    content = content.replace(targetListener, dummyListener);
    modified = true;
  }

  // 3. Ensure the modal CSS is permanently hidden with !important
  const targetCss = '#hardware-acceleration-modal .modal-area{';
  const forcedHiddenCss = '#hardware-acceleration-modal{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important;width:0!important;height:0!important}#hardware-acceleration-modal .modal-area{';
  if (content.includes(targetCss) && !content.includes(forcedHiddenCss)) {
    content = content.replace(targetCss, forcedHiddenCss);
    modified = true;
  }

  if (modified) {
    // Validate syntax before writing
    new Function(content);
    fs.writeFileSync(ruffleJs, content, 'utf8');
    console.log(`[patch-ruffle] Successfully patched and syntax-validated ${ruffleJs}`);
  } else {
    console.log(`[patch-ruffle] ${ruffleJs} already patched or targets not found`);
  }
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  patchRuffle();
}
