'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG, PATHS, verboseLog } = require('./config');
const { ensureDir } = require('./storage');

const SHARD_SIZE = 100;

function collectConversationsFromDisk(jsonDir, projectsDir, officialDir) {
  const byId = new Map();

  const addConv = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const id = raw.conversation_id || raw.id;
    if (!id) return;
    if (!raw.id) raw.id = id;
    if (!raw.conversation_id) raw.conversation_id = id;
    const existing = byId.get(id);
    if (!existing || (raw.update_time || 0) >= (existing.update_time || 0)) {
      byId.set(id, raw);
    }
  };

  // Load any previously packed official shards first (enables incremental updates without keeping json/)
  if (officialDir && fs.existsSync(officialDir)) {
    for (const f of fs.readdirSync(officialDir)) {
      if (f !== 'conversations.json' && !/^conversations-\d+\.json$/i.test(f)) continue;
      try {
        const arr = JSON.parse(fs.readFileSync(path.join(officialDir, f), 'utf8'));
        if (Array.isArray(arr)) arr.forEach(addConv);
      } catch (e) {
        verboseLog(`  Warning: skipping unreadable shard ${f}: ${e.message}`);
      }
    }
  }

  const scanDir = (dir) => {
    if (!dir || !fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        addConv(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
      } catch (e) {
        verboseLog(`  Warning: skipping unreadable JSON ${f}: ${e.message}`);
      }
    }
  };

  scanDir(jsonDir);

  if (projectsDir && fs.existsSync(projectsDir)) {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      scanDir(path.join(projectsDir, entry.name, 'json'));
    }
  }

  return Array.from(byId.values()).sort((a, b) => (b.update_time || 0) - (a.update_time || 0));
}

function buildAttachmentNameMapFromConversations(conversations) {
  const names = {};
  for (const conv of conversations) {
    if (!conv.mapping) continue;
    for (const node of Object.values(conv.mapping)) {
      const atts = node?.message?.metadata?.attachments;
      if (!Array.isArray(atts)) continue;
      for (const att of atts) {
        if (!att || !att.id || !att.name) continue;
        const fileId = String(att.id).replace(/^(sediment|file-service):\/\//, '').split('#')[0].trim();
        if (fileId && !names[fileId]) {
          // Strip sandbox directory prefixes like "user-.../mnt/data/foo.png"
          names[fileId] = path.posix.basename(String(att.name).replace(/\\/g, '/'));
        }
      }
    }
  }
  return names;
}

function buildProjectFileNameMap(projectIndexFile) {
  const names = {};
  if (!projectIndexFile || !fs.existsSync(projectIndexFile)) return names;
  try {
    const projects = JSON.parse(fs.readFileSync(projectIndexFile, 'utf8'));
    for (const proj of projects) {
      if (!Array.isArray(proj.files)) continue;
      for (const f of proj.files) {
        if (f && f.file_id && f.name && !names[f.file_id]) {
          names[f.file_id] = path.posix.basename(String(f.name).replace(/\\/g, '/'));
        }
      }
    }
  } catch {
    // Ignore unreadable project index
  }
  return names;
}

function collectDownloadedFilesFromDisk(filesDir, projectsDir) {
  const byFileId = new Map();

  const scanFilesDir = (dir) => {
    if (!dir || !fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, f);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const parsed = path.parse(f);
      const fileId = parsed.name;
      if (!fileId || byFileId.has(fileId)) continue;
      byFileId.set(fileId, {
        fileId,
        sourcePath: fullPath,
        downloadedFilename: f,
      });
    }
  };

  scanFilesDir(filesDir);

  if (projectsDir && fs.existsSync(projectsDir)) {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      scanFilesDir(path.join(projectsDir, entry.name, 'files'));
    }
  }

  return byFileId;
}

function formatUserJson(userInfo) {
  if (!userInfo || typeof userInfo !== 'object') return {};
  return {
    id: userInfo.id || null,
    email: userInfo.email || null,
    chatgpt_plus_user: userInfo.chatgpt_plus_user ?? false,
    phone_number: userInfo.phone_number || null,
    name: userInfo.name || null,
  };
}

function loadLibraryFiles(libraryIndexFile) {
  if (!libraryIndexFile || !fs.existsSync(libraryIndexFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(libraryIndexFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function buildLibraryFileNameMap(libraryItems) {
  const names = {};
  for (const item of libraryItems) {
    if (item && item.file_id && item.file_name && !names[item.file_id]) {
      names[item.file_id] = path.posix.basename(String(item.file_name).replace(/\\/g, '/'));
    }
  }
  return names;
}

function buildOfficialExport({
  officialDir = CONFIG.outputDir,
  jsonDir = PATHS.jsonDir,
  filesDir = PATHS.filesDir,
  projectsDir = PATHS.projectsDir,
  projectIndexFile = PATHS.projectIndexFile,
  libraryIndexFile = PATHS.libraryIndexFile,
  progress = {},
  userInfo = null,
  cleanupStaging = false,
} = {}) {
  ensureDir(officialDir);

  const conversations = collectConversationsFromDisk(jsonDir, projectsDir, officialDir);

  // Clean up any stale conversation shard files before writing
  for (const f of fs.readdirSync(officialDir)) {
    if (f === 'conversations.json' || /^conversations-\d+\.json$/i.test(f)) {
      fs.unlinkSync(path.join(officialDir, f));
    }
  }

  const conversationShardFiles = [];
  if (conversations.length <= SHARD_SIZE) {
    fs.writeFileSync(path.join(officialDir, 'conversations.json'), JSON.stringify(conversations));
    conversationShardFiles.push('conversations.json');
  } else {
    for (let i = 0; i < conversations.length; i += SHARD_SIZE) {
      const shardIndex = String(Math.floor(i / SHARD_SIZE)).padStart(3, '0');
      const shardName = `conversations-${shardIndex}.json`;
      const slice = conversations.slice(i, i + SHARD_SIZE);
      fs.writeFileSync(path.join(officialDir, shardName), JSON.stringify(slice));
      conversationShardFiles.push(shardName);
    }
  }

  // Collect files already downloaded directly as .dat in officialDir + any in filesDir/projectsDir
  const downloadedFiles = collectDownloadedFilesFromDisk(filesDir, projectsDir);
  for (const f of fs.readdirSync(officialDir)) {
    if (!f.endsWith('.dat')) continue;
    const fileId = path.parse(f).name;
    if (fileId && !downloadedFiles.has(fileId)) {
      downloadedFiles.set(fileId, {
        fileId,
        sourcePath: path.join(officialDir, f),
        downloadedFilename: f,
      });
    }
  }

  const convAttachmentNames = buildAttachmentNameMapFromConversations(conversations);
  const projectFileNames = buildProjectFileNameMap(projectIndexFile);
  const libraryItems = loadLibraryFiles(libraryIndexFile);
  const libraryFileNames = buildLibraryFileNameMap(libraryItems);
  const progressFileNames = progress?.fileNames || {};

  const assetFileNames = {};
  let assetCount = 0;

  for (const [fileId, info] of downloadedFiles.entries()) {
    const datName = `${fileId}.dat`;
    const destPath = path.join(officialDir, datName);
    if (path.resolve(info.sourcePath) !== path.resolve(destPath)) {
      fs.copyFileSync(info.sourcePath, destPath);
    }
    assetCount++;

    const originalName =
      progressFileNames[fileId] ||
      convAttachmentNames[fileId] ||
      libraryFileNames[fileId] ||
      projectFileNames[fileId] ||
      (info.downloadedFilename.endsWith('.dat') ? null : info.downloadedFilename);

    if (originalName) {
      assetFileNames[datName] = path.posix.basename(String(originalName).replace(/\\/g, '/'));
    }
  }

  fs.writeFileSync(
    path.join(officialDir, 'conversation_asset_file_names.json'),
    JSON.stringify(assetFileNames)
  );

  // Companion metadata files expected/supported by official index.html
  if (userInfo || !fs.existsSync(path.join(officialDir, 'user.json'))) {
    fs.writeFileSync(path.join(officialDir, 'user.json'), JSON.stringify(formatUserJson(userInfo), null, 2));
  }
  fs.writeFileSync(path.join(officialDir, 'library_files.json'), JSON.stringify(libraryItems, null, 2));
  fs.writeFileSync(path.join(officialDir, 'sectioned_conversations.json'), '[]');
  fs.writeFileSync(path.join(officialDir, 'conversation_summaries.json'), '[]');
  fs.writeFileSync(path.join(officialDir, 'user_settings.json'), '[]');
  fs.writeFileSync(path.join(officialDir, 'ads.json'), JSON.stringify({ ads_profile: [], ad_hides: [], reported_ads: [], ad_history: [] }));

  // Remove staging json/ directory if requested (official-only mode)
  if (cleanupStaging && jsonDir && fs.existsSync(jsonDir) && path.resolve(jsonDir) !== path.resolve(officialDir)) {
    fs.rmSync(jsonDir, { recursive: true, force: true });
  }

  // Generate export_manifest.json matching official format (exclude internal state files)
  const internalFiles = new Set(['export_manifest.json', '.export-progress.json', 'conversation-index.json', 'library-files.json']);
  const exportFiles = [];
  const logicalFiles = {};
  const shardSet = new Set(conversationShardFiles);

  for (const f of fs.readdirSync(officialDir).sort()) {
    if (internalFiles.has(f)) continue;
    const fullPath = path.join(officialDir, f);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;
    exportFiles.push({ path: f, size_bytes: stat.size });

    if (shardSet.has(f)) continue;
    if (f === 'index.html') {
      logicalFiles['index.html'] = { files: ['index.html'], shard_count: 1, sharded: true };
    } else {
      logicalFiles[f] = { files: [f], sharded: false };
    }
  }

  logicalFiles['conversations.json'] = {
    files: conversationShardFiles,
    shard_count: conversationShardFiles.length,
    sharded: true,
  };

  // Sort logical_files keys alphabetically
  const sortedLogicalFiles = {};
  for (const key of Object.keys(logicalFiles).sort()) {
    sortedLogicalFiles[key] = logicalFiles[key];
  }

  const manifest = {
    export_files: exportFiles,
    logical_files: sortedLogicalFiles,
    manifest_file: 'export_manifest.json',
    version: 1,
  };

  fs.writeFileSync(path.join(officialDir, 'export_manifest.json'), JSON.stringify(manifest, null, 2));

  return {
    officialDir,
    conversationCount: conversations.length,
    shardCount: conversationShardFiles.length,
    fileCount: assetCount,
  };
}

module.exports = {
  buildOfficialExport,
  collectConversationsFromDisk,
  collectDownloadedFilesFromDisk,
  buildAttachmentNameMapFromConversations,
  formatUserJson,
};
