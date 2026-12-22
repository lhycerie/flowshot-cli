import fs from 'node:fs';
import path from 'node:path';
import { FlowshotError } from './errors.js';

const MANIFEST_FILENAME = '.flowshot-manifest.json';

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function writeTextAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

// escape characters that can inject Markdown structure, tables, links, or raw HTML
export function escapeMarkdownText(text) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/([\\`[\]<>|])/g, '\\$1');
}

// sanitize relative link destination for CommonMark <...> destinations
function formatMarkdownDestination(relPath) {
  const normalized = String(relPath)
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
  return `<${normalized}>`;
}

// turn "case-1-homepage" into "Case 1 Homepage"
function formatTitle(baseName) {
  const cleaned = String(baseName || '')
    .replace(/\.(png|webp)$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  return escapeMarkdownText(cleaned);
}

function assertContainedInDir(parentDir, targetPath, label) {
  const rel = path.relative(parentDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new FlowshotError(`${label} must stay inside outDir: ${targetPath}`);
  }
  return rel;
}

function loadMergedCaptures({
  resolvedOutDir,
  manifestPath,
  currentCaptures,
  partialGroup,
  groupOrder,
}) {
  if (!partialGroup || !fs.existsSync(manifestPath)) {
    return currentCaptures;
  }

  let priorEntries = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && Array.isArray(parsed.captures)) {
      priorEntries = parsed.captures;
    }
  } catch {
    return currentCaptures;
  }

  const retainedByGroup = new Map();
  for (const entry of priorEntries) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.group !== 'string' ||
      entry.group === partialGroup ||
      typeof entry.relFromOutDir !== 'string' ||
      typeof entry.baseName !== 'string'
    ) {
      continue;
    }
    const resolvedItemPath = path.resolve(resolvedOutDir, entry.relFromOutDir);
    const rel = path.relative(resolvedOutDir, resolvedItemPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    if (!fs.existsSync(resolvedItemPath)) {
      continue;
    }
    if (!retainedByGroup.has(entry.group)) {
      retainedByGroup.set(entry.group, []);
    }
    retainedByGroup.get(entry.group).push({
      group: entry.group,
      baseName: entry.baseName,
      name: entry.name || path.basename(resolvedItemPath),
      colorScheme: entry.colorScheme || 'light',
      viewportLabel: entry.viewportLabel || null,
      path: resolvedItemPath,
    });
  }

  const currentByGroup = new Map();
  for (const item of currentCaptures) {
    if (!currentByGroup.has(item.group)) {
      currentByGroup.set(item.group, []);
    }
    currentByGroup.get(item.group).push(item);
  }

  const orderedGroupNames = [];
  const seenGroups = new Set();
  const addGroup = (g) => {
    if (!seenGroups.has(g) && (retainedByGroup.has(g) || currentByGroup.has(g))) {
      seenGroups.add(g);
      orderedGroupNames.push(g);
    }
  };

  if (Array.isArray(groupOrder)) {
    for (const g of groupOrder) {
      addGroup(g);
    }
  }
  for (const g of retainedByGroup.keys()) {
    addGroup(g);
  }
  for (const g of currentByGroup.keys()) {
    addGroup(g);
  }

  const merged = [];
  for (const g of orderedGroupNames) {
    if (currentByGroup.has(g)) {
      merged.push(...currentByGroup.get(g));
    } else if (retainedByGroup.has(g)) {
      merged.push(...retainedByGroup.get(g));
    }
  }
  return merged;
}

function toRelDestination(galleryDir, filePath) {
  const rel = `./${path.relative(galleryDir, path.resolve(filePath)).split(path.sep).join('/')}`;
  return formatMarkdownDestination(rel);
}

// generate a markdown gallery indexing captured screenshots (kept strictly inside outDir)
export function writeGallery({
  outDir,
  galleryFile = 'GALLERY.md',
  captures = [],
  viewport,
  viewports = null,
  scale,
  theme,
  frame,
  format = 'png',
  partialGroup = null,
  groupOrder = null,
  persistManifest = false,
}) {
  if (typeof galleryFile !== 'string' || galleryFile.trim().length === 0) {
    throw new FlowshotError('Gallery filename must be a non-empty string.');
  }
  if (path.isAbsolute(galleryFile) || path.win32.isAbsolute(galleryFile)) {
    throw new FlowshotError(
      `Gallery path must be relative to outDir ("${galleryFile}" is absolute).`
    );
  }

  const resolvedOutDir = path.resolve(outDir);
  const galleryPath = path.resolve(resolvedOutDir, galleryFile);
  assertContainedInDir(resolvedOutDir, galleryPath, 'Gallery path');

  if (!/\.md$/i.test(galleryPath)) {
    throw new FlowshotError(`Gallery file must end in .md: "${galleryFile}"`);
  }

  const galleryDir = path.dirname(galleryPath);
  const manifestPath = path.join(galleryDir, MANIFEST_FILENAME);

  for (const item of captures) {
    const resolvedItemPath = path.resolve(item.path);
    assertContainedInDir(resolvedOutDir, resolvedItemPath, 'Capture path');
  }

  const effectiveCaptures = loadMergedCaptures({
    resolvedOutDir,
    manifestPath,
    currentCaptures: captures,
    partialGroup,
    groupOrder,
  });

  fs.mkdirSync(galleryDir, { recursive: true });

  const vpList = Array.isArray(viewports) && viewports.length > 0 ? viewports : null;
  const distinctVpLabels = [];
  if (vpList && vpList.length > 1) {
    for (const vp of vpList) {
      if (!distinctVpLabels.includes(vp.label)) {
        distinctVpLabels.push(vp.label);
      }
    }
  } else {
    for (const item of effectiveCaptures) {
      if (item.viewportLabel && !distinctVpLabels.includes(item.viewportLabel)) {
        distinctVpLabels.push(item.viewportLabel);
      }
    }
  }
  const isMultiViewport = distinctVpLabels.length > 1;

  const viewportHeaderLine =
    vpList && vpList.length > 1
      ? `- Viewports: ${vpList.map((vp) => `\`${escapeMarkdownText(vp.label)} (${vp.width}x${vp.height})\``).join(', ')} at \`${scale}x\``
      : `- Viewport: \`${viewport.width}x${viewport.height}\` at \`${scale}x\``;

  const lines = [
    '# Flowshot Gallery',
    '',
    viewportHeaderLine,
    `- Theme: \`${escapeMarkdownText(theme)}\``,
    `- Frame: \`${escapeMarkdownText(frame)}\``,
    `- Format: \`${escapeMarkdownText(format)}\``,
    `- Screenshots: ${effectiveCaptures.length}`,
    '',
  ];

  // group captures preserving order
  const byGroup = new Map();
  for (const item of effectiveCaptures) {
    if (!byGroup.has(item.group)) {
      byGroup.set(item.group, []);
    }
    byGroup.get(item.group).push(item);
  }

  for (const [groupName, items] of byGroup.entries()) {
    lines.push(`## ${escapeMarkdownText(groupName)}`, '');

    if (isMultiViewport && theme === 'both') {
      // matrix table: rows = viewports, columns = Light | Dark
      const byBase = new Map();
      for (const item of items) {
        if (!byBase.has(item.baseName)) {
          byBase.set(item.baseName, new Map());
        }
        const vpKey = item.viewportLabel || distinctVpLabels[0];
        const vpMap = byBase.get(item.baseName);
        if (!vpMap.has(vpKey)) {
          vpMap.set(vpKey, {});
        }
        vpMap.get(vpKey)[item.colorScheme] = item;
      }

      for (const [baseName, vpMap] of byBase.entries()) {
        const safeBase = escapeMarkdownText(baseName);
        lines.push(`### ${formatTitle(baseName)}`, '');
        lines.push('| Viewport | Light | Dark |');
        lines.push('| --- | --- | --- |');
        for (const vpLabel of distinctVpLabels) {
          const pair = vpMap.get(vpLabel) || {};
          const safeVp = escapeMarkdownText(vpLabel);
          const lightCell = pair.light
            ? `![${safeBase} ${safeVp} light](${toRelDestination(galleryDir, pair.light.path)})`
            : '-';
          const darkCell = pair.dark
            ? `![${safeBase} ${safeVp} dark](${toRelDestination(galleryDir, pair.dark.path)})`
            : '-';
          lines.push(`| \`${safeVp}\` | ${lightCell} | ${darkCell} |`);
        }
        lines.push('');
      }
    } else if (isMultiViewport) {
      // responsive columns across viewports
      const byBase = new Map();
      for (const item of items) {
        if (!byBase.has(item.baseName)) {
          byBase.set(item.baseName, new Map());
        }
        const vpKey = item.viewportLabel || distinctVpLabels[0];
        byBase.get(item.baseName).set(vpKey, item);
      }

      const headers = distinctVpLabels.map((vp) => escapeMarkdownText(vp));
      for (const [baseName, vpMap] of byBase.entries()) {
        const safeBase = escapeMarkdownText(baseName);
        lines.push(`### ${formatTitle(baseName)}`, '');
        lines.push(`| ${headers.join(' | ')} |`);
        lines.push(`| ${distinctVpLabels.map(() => '---').join(' | ')} |`);
        const cells = distinctVpLabels.map((vpLabel) => {
          const match = vpMap.get(vpLabel);
          if (!match) return '-';
          const safeVp = escapeMarkdownText(vpLabel);
          return `![${safeBase} ${safeVp}](${toRelDestination(galleryDir, match.path)})`;
        });
        lines.push(`| ${cells.join(' | ')} |`, '');
      }
    } else if (theme === 'both') {
      const pairs = new Map();
      for (const item of items) {
        if (!pairs.has(item.baseName)) {
          pairs.set(item.baseName, {});
        }
        pairs.get(item.baseName)[item.colorScheme] = item;
      }

      for (const [baseName, pair] of pairs.entries()) {
        const safeBase = escapeMarkdownText(baseName);
        lines.push(`### ${formatTitle(baseName)}`, '');
        lines.push('| Light | Dark |');
        lines.push('| --- | --- |');
        const lightCell = pair.light
          ? `![${safeBase} light](${toRelDestination(galleryDir, pair.light.path)})`
          : '-';
        const darkCell = pair.dark
          ? `![${safeBase} dark](${toRelDestination(galleryDir, pair.dark.path)})`
          : '-';
        lines.push(`| ${lightCell} | ${darkCell} |`, '');
      }
    } else {
      for (const item of items) {
        const safeBase = escapeMarkdownText(item.baseName);
        lines.push(`### ${formatTitle(item.baseName)}`, '');
        lines.push(`![${safeBase}](${toRelDestination(galleryDir, item.path)})`, '');
      }
    }
  }

  if (persistManifest || partialGroup) {
    const manifestPayload = {
      version: 1,
      captures: effectiveCaptures.map((item) => ({
        group: item.group,
        baseName: item.baseName,
        name: item.name,
        colorScheme: item.colorScheme || 'light',
        viewportLabel: item.viewportLabel || null,
        relFromOutDir: path.relative(resolvedOutDir, path.resolve(item.path)),
      })),
    };
    writeTextAtomic(manifestPath, `${JSON.stringify(manifestPayload, null, 2)}\n`);
  }

  writeTextAtomic(galleryPath, lines.join('\n'));
  return galleryPath;
}
