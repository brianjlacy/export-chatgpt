'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG, PATHS, verboseLog, sleep } = require('./config');
const { createApiHeaders, fetchWithRetry, verifyToken } = require('./auth');
const { saveProgress, ensureDir, loadIndex, mergeFileRefsIntoIndexEntry } = require('./storage');
const { sanitizeProjectFolder, guessFileExtension, mimeToExtension } = require('./formatter');

function extractFileReferences(conversationData) {
  const files = [];
  const seen = new Map();
  if (!conversationData.mapping) return files;

  const conversationId = conversationData.id || conversationData.conversation_id;

  const addRef = (rawId, type, extra = {}) => {
    if (!rawId || typeof rawId !== 'string') return;
    const fileId = rawId.replace(/^(sediment|file-service):\/\//, '').trim();
    if (!fileId) return;
    const existing = seen.get(fileId);
    if (existing) {
      if (!existing.fileName && extra.fileName) existing.fileName = extra.fileName;
      if (!existing.mimeType && extra.mimeType) existing.mimeType = extra.mimeType;
      if (!existing.sizeBytes && extra.sizeBytes) existing.sizeBytes = extra.sizeBytes;
      return;
    }
    const entry = {
      fileId,
      conversationId,
      type,
      metadata: extra.metadata || {},
      sizeBytes: extra.sizeBytes,
    };
    if (extra.fileName) entry.fileName = extra.fileName;
    if (extra.mimeType) entry.mimeType = extra.mimeType;
    seen.set(fileId, entry);
    files.push(entry);
  };

  for (const node of Object.values(conversationData.mapping)) {
    if (!node.message) continue;
    const content = node.message.content;

    if (content) {
      // Multimodal messages: images, canvas pointers, and other asset pointers
      if (content.content_type === 'multimodal_text' && content.parts) {
        for (const part of content.parts) {
          if (!part || !part.asset_pointer) continue;

          let type = 'attachment';
          if (part.content_type === 'image_asset_pointer') {
            type = 'image';
          } else if (part.content_type === 'canvas_asset_pointer' || part.content_type === 'canvas') {
            type = 'canvas';
          }

          addRef(part.asset_pointer, type, {
            metadata: part.metadata || {},
            sizeBytes: part.size_bytes,
          });
        }
      }

      // Standalone canvas content type
      if ((content.content_type === 'canvas' || content.content_type === 'canvas_asset_pointer') && content.asset_pointer) {
        addRef(content.asset_pointer, 'canvas', {
          metadata: content.metadata || {},
          sizeBytes: content.size_bytes,
        });
      }
    }

    // Message metadata attachments (user-uploaded PDFs, ZIPs, Office docs, images, etc.)
    const attachments = node.message.metadata?.attachments;
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        if (!att || !att.id) continue;
        const mime = att.mime_type || att.mimeType || '';
        const type = mime.startsWith('image/') ? 'image' : 'attachment';
        addRef(att.id, type, {
          fileName: att.name || undefined,
          mimeType: mime || undefined,
          sizeBytes: att.size,
        });
      }
    }

    // Code Interpreter / tool aggregate_result image or file outputs
    const aggMessages = node.message.metadata?.aggregate_result?.messages;
    if (Array.isArray(aggMessages)) {
      for (const am of aggMessages) {
        if (am && typeof am.image_url === 'string' && /^(sediment|file-service):\/\//.test(am.image_url)) {
          addRef(am.image_url, 'image');
        }
      }
    }
  }

  return files;
}

// File IDs are not URL-safe. ChatGPT composes some of them from several parts
// joined by '#' (e.g. "1db2089...#file_00000000845...#p_0.ecfab8dfdb.jpg").
// Interpolated raw, the first '#' starts the URL fragment: everything after it
// — including the ?conversation_id= query string — is dropped by the client and
// never sent. The server then sees a request with no conversation_id and
// answers 422 Unprocessable Entity, so every such file fails permanently.
async function getFileDownloadUrl(accessToken, fileId, conversationId) {
  const url = `${CONFIG.apiBase}/files/download/${encodeURIComponent(fileId)}`
    + `?conversation_id=${encodeURIComponent(conversationId)}&inline=false`;
  const response = await fetchWithRetry(url, {
    headers: createApiHeaders(accessToken),
  });
  return response.json();
}

async function downloadFile(downloadUrl, outputPath, accessToken) {
  // Include auth headers — Teams download URLs require them (not pre-signed public CDN)
  const headers = accessToken ? createApiHeaders(accessToken) : {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(downloadUrl, { headers });
      if (!response.ok) {
        throw new Error(`File download failed: HTTP ${response.status}`);
      }
      const contentType = response.headers.get('content-type') || '';
      const buffer = Buffer.from(await response.arrayBuffer());
      ensureDir(path.dirname(outputPath));
      fs.writeFileSync(outputPath, buffer);
      return { bytes: buffer.length, contentType };
    } catch (error) {
      if (attempt === 2) throw error;
      await sleep(2000);
    }
  }
}

function getExtensionFromFilename(fileName) {
  if (!fileName) return '';
  const ext = path.extname(fileName);
  return ext || '';
}

async function downloadConversationFiles(accessToken, conversationData, filesDir, progress, convIndexEntry) {
  const allRefs = extractFileReferences(conversationData);

  if (convIndexEntry) {
    mergeFileRefsIntoIndexEntry(convIndexEntry, allRefs);
  }

  const fileRefs = allRefs.filter(ref => {
    if (ref.type === 'image') return CONFIG.downloadImages;
    if (ref.type === 'canvas') return CONFIG.downloadCanvas;
    return CONFIG.downloadAttachments;
  });
  if (fileRefs.length === 0) return 0;

  let downloadedCount = 0;

  for (const ref of fileRefs) {
    if (progress.downloadedFileIds.includes(ref.fileId)) continue;
    if (progress.failedFileIds[ref.fileId]) continue;

    try {
      verboseLog(`    Downloading ${ref.type}: ${ref.fileId}${ref.sizeBytes ? ` (${ref.sizeBytes} bytes)` : ''}`);
      const dlInfo = await getFileDownloadUrl(accessToken, ref.fileId, ref.conversationId);

      if (dlInfo.status !== 'success' || !dlInfo.download_url) {
        const errorCode = dlInfo.error_code || 'unknown';
        if (errorCode === 'file_not_found') {
          progress.failedFileIds[ref.fileId] = errorCode;
          saveProgress(progress);
        }
        console.log(`    Warning: Could not get download URL for ${ref.fileId} (${errorCode})`);
        verboseLog(`    Response: ${JSON.stringify(dlInfo)}`);
        continue;
      }

      const filenameExt = getExtensionFromFilename(dlInfo.file_name || ref.fileName);
      const ext = CONFIG.officialExport
        ? '.dat'
        : (filenameExt || mimeToExtension(ref.mimeType) || guessFileExtension({ metadata: ref.metadata }));
      const targetDir = CONFIG.officialExport ? CONFIG.outputDir : filesDir;
      const outputPath = path.join(targetDir, `${ref.fileId}${ext}`);

      // Security fix S2: log only the base URL, not the signed query params.
      verboseLog(`    Download URL: ${dlInfo.download_url.split('?')[0]} [+signature]`);
      const result = await downloadFile(dlInfo.download_url, outputPath, accessToken);

      // If we guessed the extension, check if Content-Type gives a more accurate one
      if (!CONFIG.officialExport && !filenameExt && result.contentType) {
        const ctExt = mimeToExtension(result.contentType);
        if (ctExt && ctExt !== ext) {
          const betterPath = path.join(targetDir, `${ref.fileId}${ctExt}`);
          try { fs.renameSync(outputPath, betterPath); } catch (e) {
            verboseLog(`    Warning: Could not rename ${outputPath} to ${betterPath}: ${e.message}`);
          }
        }
      }

      if (!progress.fileNames) progress.fileNames = {};
      const recordedName = dlInfo.file_name || (ref.fileName ? path.basename(ref.fileName) : null);
      if (recordedName) progress.fileNames[ref.fileId] = recordedName;

      progress.downloadedFileIds.push(ref.fileId);
      saveProgress(progress);
      downloadedCount++;

    } catch (error) {
      if (error.authError) {
        const tokenValid = await verifyToken(accessToken);
        if (!tokenValid) throw error;
        // Token is valid — this is file-specific access denial, not token expiry
        progress.failedFileIds[ref.fileId] = 'access_denied';
        saveProgress(progress);
        console.log(`    Warning: Access denied for file ${ref.fileId} from conversation "${conversationData.title || conversationData.id}" [${ref.conversationId}] — skipping`);
        continue;
      }
      if (error.status === 404 || error.status === 422) {
        progress.failedFileIds[ref.fileId] = error.status === 404 ? 'file_not_found' : 'invalid_file_id';
        saveProgress(progress);
        verboseLog(`    Skipping unavailable file ${ref.fileId} (HTTP ${error.status})`);
        continue;
      }
      const convTitle = conversationData.title || conversationData.id;
      console.log(`    Warning: Failed to download file ${ref.fileId} from conversation "${convTitle}" [${ref.conversationId}]: ${error.message}`);
    }
  }

  return downloadedCount;
}

async function downloadProjectFiles(accessToken, project, progress) {
  if (!project.files || project.files.length === 0) return 0;

  const folderName = sanitizeProjectFolder(project.name);
  const filesDir = path.join(PATHS.projectsDir, folderName, 'files');
  let count = 0;

  for (const file of project.files) {
    const fileId = file.file_id;
    if (!fileId || progress.downloadedFileIds.includes(fileId)) continue;
    if (progress.failedFileIds[fileId]) continue;

    try {
      const url = `${CONFIG.apiBase}/files/download/${encodeURIComponent(fileId)}?gizmo_id=${encodeURIComponent(project.id)}`;
      const response = await fetchWithRetry(url, { headers: createApiHeaders(accessToken) });
      const dlInfo = await response.json();

      if (dlInfo.status !== 'success' || !dlInfo.download_url) {
        const errorCode = dlInfo.error_code || 'unknown';
        if (errorCode === 'file_not_found') {
          progress.failedFileIds[fileId] = errorCode;
          saveProgress(progress);
        }
        continue;
      }

      const filenameExt = getExtensionFromFilename(dlInfo.file_name || file.name);
      const ext = CONFIG.officialExport ? '.dat' : (filenameExt || mimeToExtension(file.type) || '');
      const targetDir = CONFIG.officialExport ? CONFIG.outputDir : filesDir;
      const outputPath = path.join(targetDir, `${fileId}${ext}`);

      // Security fix S2: log only the base URL, not the signed query params.
      verboseLog(`    Download URL: ${dlInfo.download_url.split('?')[0]} [+signature]`);
      const result = await downloadFile(dlInfo.download_url, outputPath, accessToken);

      // If we guessed the extension, check if Content-Type gives a more accurate one
      if (!CONFIG.officialExport && !filenameExt && result.contentType) {
        const ctExt = mimeToExtension(result.contentType);
        if (ctExt && ctExt !== ext) {
          const betterPath = path.join(targetDir, `${fileId}${ctExt}`);
          try { fs.renameSync(outputPath, betterPath); } catch (e) {
            verboseLog(`    Warning: Could not rename ${outputPath} to ${betterPath}: ${e.message}`);
          }
        }
      }
      if (!progress.fileNames) progress.fileNames = {};
      const recordedName = dlInfo.file_name || (file.name ? path.basename(file.name) : null);
      if (recordedName) progress.fileNames[fileId] = recordedName;

      progress.downloadedFileIds.push(fileId);
      saveProgress(progress);
      count++;

    } catch (error) {
      if (error.authError) {
        const tokenValid = await verifyToken(accessToken);
        if (!tokenValid) throw error;
        progress.failedFileIds[fileId] = 'access_denied';
        saveProgress(progress);
        console.log(`    Warning: Access denied for project file "${file.name || fileId}" [${fileId}] from project "${project.name}" — skipping`);
        continue;
      }
      if (error.status === 404 || error.status === 422) {
        progress.failedFileIds[fileId] = error.status === 404 ? 'file_not_found' : 'invalid_file_id';
        saveProgress(progress);
        verboseLog(`    Skipping unavailable project file ${fileId} (HTTP ${error.status})`);
        continue;
      }
      console.log(`    Warning: Failed to download project file "${file.name || fileId}" [${fileId}] from project "${project.name}": ${error.message}`);
    }
  }

  return count;
}

function passesFilter(type) {
  if (type === 'image') return CONFIG.downloadImages;
  if (type === 'canvas') return CONFIG.downloadCanvas;
  return CONFIG.downloadAttachments;
}

async function retryPendingFiles(accessToken, progress) {
  const pending = [];

  // Regular conversations — skip entries merged from projects (_project_id)
  const mainIndex = loadIndex();
  for (const conv of mainIndex.values()) {
    if (conv._project_id || !conv.files?.length) continue;
    for (const ref of conv.files) {
      if (!progress.downloadedFileIds.includes(ref.fileId) && !progress.failedFileIds[ref.fileId] && passesFilter(ref.type)) {
        pending.push({ ...ref, conversationId: conv.id, filesDir: PATHS.filesDir });
      }
    }
  }

  // Project conversations — read each project's conversation index from disk
  if (fs.existsSync(PATHS.projectsDir)) {
    for (const entry of fs.readdirSync(PATHS.projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const convIndexFile = path.join(PATHS.projectsDir, entry.name, 'conversation-index.json');
      if (!fs.existsSync(convIndexFile)) continue;
      let convs;
      try { convs = JSON.parse(fs.readFileSync(convIndexFile, 'utf8')); } catch { continue; }
      const filesDir = path.join(PATHS.projectsDir, entry.name, 'files');
      for (const conv of convs) {
        if (!conv.files?.length) continue;
        for (const ref of conv.files) {
          if (!progress.downloadedFileIds.includes(ref.fileId) && !progress.failedFileIds[ref.fileId] && passesFilter(ref.type)) {
            pending.push({ ...ref, conversationId: conv.id, filesDir });
          }
        }
      }
    }
  }

  if (pending.length === 0) return 0;
  console.log(`\nRetrying ${pending.length} previously encountered file(s) not yet downloaded...`);

  let succeeded = 0;
  for (const ref of pending) {
    try {
      verboseLog(`    Retrying ${ref.type}: ${ref.fileId}`);
      const dlInfo = await getFileDownloadUrl(accessToken, ref.fileId, ref.conversationId);

      if (dlInfo.status !== 'success' || !dlInfo.download_url) {
        const errorCode = dlInfo.error_code || 'unknown';
        if (errorCode === 'file_not_found') {
          progress.failedFileIds[ref.fileId] = errorCode;
          saveProgress(progress);
        }
        console.log(`    Warning: Could not get download URL for ${ref.fileId} (${errorCode})`);
        verboseLog(`    Response: ${JSON.stringify(dlInfo)}`);
        continue;
      }

      const filenameExt = getExtensionFromFilename(dlInfo.file_name);
      const ext = CONFIG.officialExport ? '.dat' : (filenameExt || guessFileExtension({ metadata: ref.metadata }));
      const targetDir = CONFIG.officialExport ? CONFIG.outputDir : ref.filesDir;
      const outputPath = path.join(targetDir, `${ref.fileId}${ext}`);

      verboseLog(`    Download URL: ${dlInfo.download_url.split('?')[0]} [+signature]`);
      const result = await downloadFile(dlInfo.download_url, outputPath, accessToken);

      if (!CONFIG.officialExport && !filenameExt && result.contentType) {
        const ctExt = mimeToExtension(result.contentType);
        if (ctExt && ctExt !== ext) {
          const betterPath = path.join(targetDir, `${ref.fileId}${ctExt}`);
          try { fs.renameSync(outputPath, betterPath); } catch (e) {
            verboseLog(`    Warning: Could not rename ${outputPath} to ${betterPath}: ${e.message}`);
          }
        }
      }

      if (!progress.fileNames) progress.fileNames = {};
      const recordedName = dlInfo.file_name || (ref.fileName ? path.basename(ref.fileName) : null);
      if (recordedName) progress.fileNames[ref.fileId] = recordedName;

      progress.downloadedFileIds.push(ref.fileId);
      saveProgress(progress);
      succeeded++;
    } catch (error) {
      if (error.authError) {
        const tokenValid = await verifyToken(accessToken);
        if (!tokenValid) throw error;
        progress.failedFileIds[ref.fileId] = 'access_denied';
        saveProgress(progress);
        console.log(`    Warning: Access denied for file ${ref.fileId} — skipping`);
        continue;
      }
      if (error.status === 404 || error.status === 422) {
        progress.failedFileIds[ref.fileId] = error.status === 404 ? 'file_not_found' : 'invalid_file_id';
        saveProgress(progress);
        verboseLog(`    Skipping unavailable file ${ref.fileId} (HTTP ${error.status})`);
        continue;
      }
      console.log(`    Warning: Failed to retry file ${ref.fileId}: ${error.message}`);
    }
  }

  return succeeded;
}

async function downloadLibraryFiles(accessToken, libraryItems, filesDir, progress) {
  if (!Array.isArray(libraryItems) || libraryItems.length === 0) return 0;

  let count = 0;

  for (const item of libraryItems) {
    const fileId = item?.file_id;
    if (!fileId) continue;
    if (progress.downloadedFileIds.includes(fileId)) continue;
    if (progress.failedFileIds[fileId]) continue;

    try {
      const qs = item.origination_thread_id
        ? `?conversation_id=${encodeURIComponent(item.origination_thread_id)}&inline=false`
        : '?inline=false';
      const url = `${CONFIG.apiBase}/files/download/${encodeURIComponent(fileId)}${qs}`;
      verboseLog(`    Downloading library file: ${item.file_name || fileId} [${fileId}]`);
      const response = await fetchWithRetry(url, { headers: createApiHeaders(accessToken) });
      const dlInfo = await response.json();

      if (dlInfo.status !== 'success' || !dlInfo.download_url) {
        const errorCode = dlInfo.error_code || 'unknown';
        if (errorCode === 'file_not_found') {
          progress.failedFileIds[fileId] = errorCode;
          saveProgress(progress);
        }
        console.log(`    Warning: Could not get download URL for library file ${fileId} (${errorCode})`);
        continue;
      }

      const filenameExt = getExtensionFromFilename(dlInfo.file_name || item.file_name) || (item.file_extension ? `.${item.file_extension}` : '');
      const ext = CONFIG.officialExport ? '.dat' : (filenameExt || mimeToExtension(item.mime_type) || '');
      const targetDir = CONFIG.officialExport ? CONFIG.outputDir : filesDir;
      const outputPath = path.join(targetDir, `${fileId}${ext}`);

      verboseLog(`    Download URL: ${dlInfo.download_url.split('?')[0]} [+signature]`);
      const result = await downloadFile(dlInfo.download_url, outputPath, accessToken);

      if (!CONFIG.officialExport && !filenameExt && result.contentType) {
        const ctExt = mimeToExtension(result.contentType);
        if (ctExt && ctExt !== ext) {
          const betterPath = path.join(targetDir, `${fileId}${ctExt}`);
          try { fs.renameSync(outputPath, betterPath); } catch (e) {
            verboseLog(`    Warning: Could not rename ${outputPath} to ${betterPath}: ${e.message}`);
          }
        }
      }

      if (!progress.fileNames) progress.fileNames = {};
      const recordedName = dlInfo.file_name || item.file_name;
      if (recordedName) progress.fileNames[fileId] = path.posix.basename(String(recordedName).replace(/\\/g, '/'));

      progress.downloadedFileIds.push(fileId);
      saveProgress(progress);
      count++;
    } catch (error) {
      if (error.authError) {
        const tokenValid = await verifyToken(accessToken);
        if (!tokenValid) throw error;
        progress.failedFileIds[fileId] = 'access_denied';
        saveProgress(progress);
        console.log(`    Warning: Access denied for library file "${item.file_name || fileId}" [${fileId}] — skipping`);
        continue;
      }
      if (error.status === 404 || error.status === 422) {
        progress.failedFileIds[fileId] = error.status === 404 ? 'file_not_found' : 'invalid_file_id';
        saveProgress(progress);
        verboseLog(`    Skipping unavailable library file ${fileId} (HTTP ${error.status})`);
        continue;
      }
      console.log(`    Warning: Failed to download library file "${item.file_name || fileId}" [${fileId}]: ${error.message}`);
    }
  }

  return count;
}

module.exports = {
  extractFileReferences,
  getFileDownloadUrl,
  downloadFile,
  getExtensionFromFilename,
  downloadConversationFiles,
  downloadProjectFiles,
  downloadLibraryFiles,
  retryPendingFiles,
};
