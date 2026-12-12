'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG, PATHS } = require('./config');
const { createApiHeaders, fetchWithRetry, throttle } = require('./auth');
const { saveIndex, saveProgress, ensureDir } = require('./storage');
const { sanitizeProjectFolder } = require('./formatter');


function toTimestampMs(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') {
    return value > 1e12 ? value : value * 1000;
  }
  const parsed = Date.parse(value);
  return isNaN(parsed) ? 0 : parsed;
}

async function fetchUserInfo(accessToken) {
  const url = `${CONFIG.apiBase}/me`;
  const response = await fetchWithRetry(url, {
    headers: createApiHeaders(accessToken),
  });
  return response.json();
}

async function fetchLibraryFiles(accessToken) {
  console.log('Fetching library files...');

  const byKey = new Map();
  let hadExisting = false;
  if (PATHS.libraryIndexFile && fs.existsSync(PATHS.libraryIndexFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(PATHS.libraryIndexFile, 'utf8'));
      if (Array.isArray(existing) && existing.length > 0) {
        for (const item of existing) {
          const key = item.file_id || (typeof item.id === 'string' ? item.id : item.id?.id);
          if (key) byKey.set(key, item);
        }
        hadExisting = byKey.size > 0;
      }
    } catch {
      // Start fresh
    }
  }

  let cursor = null;
  let hasMore = true;
  let newCount = 0;
  let pagesWithNoNew = 0;

  while (hasMore) {
    const url = `${CONFIG.apiBase}/files/library`;
    const body = {
      cursor,
      limit: 50,
      categories: [],
      source: null,
      include_hidden_files: false,
      exclude_embedded_artifacts: false,
      include_uploaded_files: true,
      include_saved_entities: true,
      include_sites: true,
      trashed_only: false,
      external_account_keys: {},
      providers: [],
    };

    try {
      await throttle();
      const response = await fetchWithRetry(url, {
        method: 'POST',
        headers: createApiHeaders(accessToken),
        body: JSON.stringify(body),
      });

      const data = await response.json();
      const pageItems = data.items || [];
      let pageNewCount = 0;

      for (const item of pageItems) {
        const key = item.file_id || (typeof item.id === 'string' ? item.id : item.id?.id);
        if (!key) continue;
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, item);
          newCount++;
          pageNewCount++;
        } else if (toTimestampMs(item.updated_at) > toTimestampMs(existing.updated_at)) {
          byKey.set(key, item);
          pageNewCount++;
        }
      }

      console.log(`  Found ${byKey.size} library file(s) (${newCount} new)...`);

      if (hadExisting) {
        if (pageNewCount === 0) {
          pagesWithNoNew++;
          if (pagesWithNoNew >= 2) {
            console.log('  No new library files found, index appears up to date.');
            hasMore = false;
            break;
          }
        } else {
          pagesWithNoNew = 0;
        }
      }

      cursor = data.cursor || null;
      if (!cursor || pageItems.length === 0) {
        hasMore = false;
      }
    } catch (error) {
      if (error.authError) {
        console.log('\n  Token expired during library file indexing.\n');
        throw error;
      }
      throw error;
    }
  }

  const items = Array.from(byKey.values()).sort(
    (a, b) => toTimestampMs(b.updated_at || b.record_creation_time) - toTimestampMs(a.updated_at || a.record_creation_time)
  );

  if (PATHS.libraryIndexFile) {
    ensureDir(path.dirname(PATHS.libraryIndexFile));
    fs.writeFileSync(PATHS.libraryIndexFile, JSON.stringify(items, null, 2));
  }

  console.log(`  Library index complete: ${items.length} file(s)\n`);
  return items;
}

async function fetchConversation(accessToken, conversationId) {
  const url = `${CONFIG.apiBase}/conversation/${conversationId}`;
  const response = await fetchWithRetry(url, {
    headers: createApiHeaders(accessToken),
  });
  return response.json();
}

// Paginate a single is_archived bucket. Separate resume offsets per bucket
// ensure archived + active don't clobber each other's progress state.
async function fetchConversationListBucket(accessToken, existingIndex, progress, isArchived) {
  const archivedFlag = isArchived ? 'true' : 'false';
  const bucketLabel = isArchived ? 'archived' : 'active';
  const offsetKey = isArchived ? 'lastArchivedOffset' : 'lastOffset';
  const completeKey = isArchived ? 'archivedIndexingComplete' : 'indexingComplete';

  const startOffset = progress[completeKey] ? 0 : (progress[offsetKey] || 0);
  if (startOffset > 0) {
    console.log(`  [${bucketLabel}] Resuming from offset ${startOffset}...`);
  }

  let offset = startOffset;
  let hasMore = true;
  let newCount = 0;
  let pagesWithNoNew = 0;

  while (hasMore) {
    const url = `${CONFIG.apiBase}/conversations?offset=${offset}&limit=${CONFIG.conversationsPerPage}&order=updated&is_archived=${archivedFlag}`;

    try {
      await throttle();
      const response = await fetchWithRetry(url, {
        headers: createApiHeaders(accessToken),
      });

      const data = await response.json();

      if (data.items && data.items.length > 0) {
        let pageNewCount = 0;
        let pageUpdatedCount = 0;
        for (const conv of data.items) {
          const existing = existingIndex.get(conv.id);
          if (!existing) {
            // Tag so downstream can distinguish if needed.
            existingIndex.set(conv.id, { ...conv, _archived: isArchived });
            newCount++;
            pageNewCount++;
          } else if (toTimestampMs(conv.update_time) > toTimestampMs(existing.update_time)) {
            // Conversation was modified since last index — mark for incremental re-download
            existingIndex.set(conv.id, { ...existing, ...conv, _archived: isArchived, _needsUpdate: true });
            pageUpdatedCount++;
            pageNewCount++;
          }
        }

        saveIndex(existingIndex);
        progress[offsetKey] = offset + data.items.length;
        saveProgress(progress);

        const updateSuffix = pageUpdatedCount > 0 ? `, ${pageUpdatedCount} updated` : '';
        console.log(`  [${bucketLabel}] Found ${existingIndex.size} conversations (${newCount} new${updateSuffix})...`);
        offset += data.items.length;

        if (pageNewCount === 0) {
          pagesWithNoNew++;
          if (pagesWithNoNew >= 3) {
            console.log(`  [${bucketLabel}] No new conversations found, bucket appears complete.`);
            hasMore = false;
            break;
          }
        } else {
          pagesWithNoNew = 0;
        }

        hasMore = data.items.length === CONFIG.conversationsPerPage;
      } else {
        hasMore = false;
      }
    } catch (error) {
      if (error.authError) {
        console.log(`\n  Token expired during ${bucketLabel} indexing. Progress saved.`);
        console.log(`   Run again with a fresh token to continue from offset ${offset}.\n`);
        throw error;
      }
      throw error;
    }
  }

  progress[completeKey] = true;
  saveProgress(progress);

  return newCount;
}

async function fetchConversationListIncremental(accessToken, existingIndex, progress) {
  console.log('Fetching conversation list...');

  // Always fetch the active (non-archived) bucket first — matches upstream
  // behaviour exactly when --include-archived is not set.
  await fetchConversationListBucket(accessToken, existingIndex, progress, false);

  // OpenAI's conversation listing defaults to is_archived=false, so
  // archived chats are silently excluded unless we ask explicitly.
  // Users on accounts that have ever bulk-archived can be missing a
  // significant chunk of history without any error surface.
  if (CONFIG.includeArchived) {
    console.log('\nFetching archived conversation list...');
    await fetchConversationListBucket(accessToken, existingIndex, progress, true);
  }

  console.log(`  Index complete: ${existingIndex.size} total conversations\n`);
  return existingIndex;
}

async function fetchProjectList(accessToken, progress) {
  console.log('Fetching project list...');

  const projects = [];
  let cursor = progress.projectsIndexingComplete ? null : (progress.projectsLastCursor || null);

  if (fs.existsSync(PATHS.projectIndexFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(PATHS.projectIndexFile, 'utf8'));
      if (Array.isArray(existing)) {
        projects.push(...existing);
        if (cursor) {
          console.log(`  Resuming from cursor (${projects.length} projects so far)...`);
        }
      }
    } catch (e) {
      // Start fresh
    }
  }

  let hasMore = true;

  while (hasMore) {
    let url = `${CONFIG.apiBase}/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0`;
    if (cursor) {
      url += `&cursor=${encodeURIComponent(cursor)}`;
    }

    try {
      await throttle();
      const response = await fetchWithRetry(url, {
        headers: createApiHeaders(accessToken),
      });

      const data = await response.json();

      if (data.items && data.items.length > 0) {
        for (const item of data.items) {
          const g = item.gizmo?.gizmo || item.gizmo;
          if (!g || !g.id) continue;

          const project = {
            id: g.id,
            name: g.display?.name || 'Untitled Project',
            description: g.display?.description || '',
            instructions: g.instructions || '',
            workspace_id: g.workspace_id || null,
            created_at: g.created_at || null,
            updated_at: g.updated_at || null,
            num_interactions: g.num_interactions || 0,
            files: (item.gizmo?.files || []).map(f => ({
              id: f.id,
              file_id: f.file_id,
              name: f.name,
              type: f.type,
              size: f.size,
            })),
            conversation_count: null,
          };

          const existingIdx = projects.findIndex(p => p.id === project.id);
          if (existingIdx < 0) {
            projects.push(project);
          } else {
            // Preserve previously recorded conversation_count while refreshing metadata/files
            projects[existingIdx] = {
              ...project,
              conversation_count: projects[existingIdx].conversation_count ?? project.conversation_count,
            };
          }
        }

        console.log(`  Found ${projects.length} projects...`);
      }

      cursor = data.cursor || null;
      progress.projectsLastCursor = cursor;

      ensureDir(PATHS.projectsDir);
      fs.writeFileSync(PATHS.projectIndexFile, JSON.stringify(projects, null, 2));
      saveProgress(progress);

      if (!cursor) {
        hasMore = false;
      }
    } catch (error) {
      if (error.authError) {
        console.log('\n  Token expired during project indexing. Progress saved.');
        throw error;
      }
      throw error;
    }
  }

  progress.projectsIndexingComplete = true;
  saveProgress(progress);

  console.log(`  Project index complete: ${projects.length} projects\n`);
  return projects;
}

async function fetchProjectConversations(accessToken, project, progress) {
  const projectId = project.id;

  if (!progress.projects[projectId]) {
    progress.projects[projectId] = {
      name: project.name,
      indexingComplete: false,
      lastCursor: null,
      downloadedIds: [],
    };
    saveProgress(progress);
  }

  const projProgress = progress.projects[projectId];

  const folderName = sanitizeProjectFolder(project.name);
  const projectDir = path.join(PATHS.projectsDir, folderName);
  const projectConvIndexFile = path.join(projectDir, 'conversation-index.json');

  let conversations = [];
  if (fs.existsSync(projectConvIndexFile)) {
    try {
      conversations = JSON.parse(fs.readFileSync(projectConvIndexFile, 'utf8'));
    } catch (e) {
      // Start fresh
    }
  }

  let cursor = projProgress.indexingComplete ? '0' : (projProgress.lastCursor || '0');
  let hasMore = true;

  while (hasMore) {
    const url = `${CONFIG.apiBase}/gizmos/${projectId}/conversations?cursor=${encodeURIComponent(cursor)}`;

    try {
      await throttle();
      const response = await fetchWithRetry(url, {
        headers: createApiHeaders(accessToken),
      });

      const data = await response.json();

      if (data.items && data.items.length > 0) {
        for (const conv of data.items) {
          const existingIdx = conversations.findIndex(c => c.id === conv.id);
          if (existingIdx < 0) {
            conversations.push(conv);
          } else if (toTimestampMs(conv.update_time) > toTimestampMs(conversations[existingIdx].update_time)) {
            conversations[existingIdx] = { ...conversations[existingIdx], ...conv, _needsUpdate: true };
          }
        }
      }

      cursor = data.cursor || null;
      projProgress.lastCursor = cursor;

      ensureDir(projectDir);
      fs.writeFileSync(projectConvIndexFile, JSON.stringify(conversations, null, 2));
      saveProgress(progress);

      if (!cursor) {
        hasMore = false;
      }
    } catch (error) {
      if (error.authError) {
        console.log(`\n  Token expired while indexing project "${project.name}". Progress saved.`);
        throw error;
      }
      throw error;
    }
  }

  projProgress.indexingComplete = true;

  // Update conversation count in project index
  project.conversation_count = conversations.length;
  if (fs.existsSync(PATHS.projectIndexFile)) {
    try {
      const projectIndex = JSON.parse(fs.readFileSync(PATHS.projectIndexFile, 'utf8'));
      const idx = projectIndex.findIndex(p => p.id === projectId);
      if (idx >= 0) {
        projectIndex[idx].conversation_count = conversations.length;
        fs.writeFileSync(PATHS.projectIndexFile, JSON.stringify(projectIndex, null, 2));
      }
    } catch (e) {
      // Ignore
    }
  }

  saveProgress(progress);
  return conversations;
}

module.exports = {
  toTimestampMs,
  fetchUserInfo,
  fetchLibraryFiles,
  fetchConversation,
  fetchConversationListIncremental,
  fetchProjectList,
  fetchProjectConversations,
};
