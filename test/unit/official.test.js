'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractFileReferences } = require('../../lib/downloader');
const { buildOfficialExport } = require('../../lib/official');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'export-chatgpt-official-'));
}

describe('extractFileReferences (metadata.attachments & deduplication)', () => {
  test('extracts non-image and image files from message.metadata.attachments', () => {
    const conv = {
      conversation_id: 'conv-1',
      mapping: {
        n1: {
          message: {
            content: { content_type: 'text', parts: ['Please check these files'] },
            metadata: {
              attachments: [
                { id: 'file_abc123', name: 'report.pdf', mime_type: 'application/pdf', size: 1234 },
                { id: 'file_img456', name: '/mnt/data/chart.png', mime_type: 'image/png', size: 5678 },
              ],
            },
          },
        },
      },
    };

    const refs = extractFileReferences(conv);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({
      fileId: 'file_abc123',
      conversationId: 'conv-1',
      type: 'attachment',
      fileName: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1234,
    });
    expect(refs[1]).toMatchObject({
      fileId: 'file_img456',
      conversationId: 'conv-1',
      type: 'image',
      fileName: '/mnt/data/chart.png',
      mimeType: 'image/png',
    });
  });

  test('deduplicates file IDs shared between multimodal_text and metadata.attachments while keeping fileName', () => {
    const conv = {
      conversation_id: 'conv-2',
      mapping: {
        n1: {
          message: {
            content: {
              content_type: 'multimodal_text',
              parts: [
                { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_dup1', size_bytes: 999 },
              ],
            },
            metadata: {
              attachments: [
                { id: 'file_dup1', name: 'screenshot.png', mime_type: 'image/png', size: 999 },
              ],
            },
          },
        },
      },
    };

    const refs = extractFileReferences(conv);
    expect(refs).toHaveLength(1);
    expect(refs[0].fileId).toBe('file_dup1');
    expect(refs[0].type).toBe('image');
    expect(refs[0].fileName).toBe('screenshot.png');
  });
});

describe('buildOfficialExport', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('packs regular + project conversations, .dat files, asset names, user.json, existing index.html, and manifest', () => {
    const jsonDir = path.join(tmpDir, 'json');
    const filesDir = path.join(tmpDir, 'files');
    const projJsonDir = path.join(tmpDir, 'projects', 'MyProj', 'json');
    const projFilesDir = path.join(tmpDir, 'projects', 'MyProj', 'files');
    const officialDir = path.join(tmpDir, 'official');

    fs.mkdirSync(jsonDir, { recursive: true });
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(projJsonDir, { recursive: true });
    fs.mkdirSync(projFilesDir, { recursive: true });
    fs.mkdirSync(officialDir, { recursive: true });
    fs.writeFileSync(path.join(officialDir, 'index.html'), '<!doctype html><html><body>viewer</body></html>');

    fs.writeFileSync(
      path.join(jsonDir, '2026-12-10_Chat1_c1.json'),
      JSON.stringify({
        conversation_id: 'c1',
        title: 'Chat 1',
        update_time: 100,
        mapping: {
          n1: {
            message: {
              metadata: {
                attachments: [{ id: 'file_pdf1', name: 'mnt/data/doc.pdf', mime_type: 'application/pdf' }],
              },
            },
          },
        },
      })
    );

    fs.writeFileSync(
      path.join(projJsonDir, '2026-12-10_ProjChat_c2.json'),
      JSON.stringify({
        conversation_id: 'c2',
        title: 'Proj Chat',
        update_time: 200,
        mapping: {},
      })
    );

    fs.writeFileSync(path.join(filesDir, 'file_pdf1.pdf'), Buffer.from('%PDF-1.4 test'));
    fs.writeFileSync(path.join(projFilesDir, 'file_img2.png'), Buffer.from('PNGDATA'));

    const result = buildOfficialExport({
      officialDir,
      jsonDir,
      filesDir,
      projectsDir: path.join(tmpDir, 'projects'),
      progress: { fileNames: { file_img2: 'hero.png' } },
      userInfo: { id: 'user-1', email: 'a@b.com', name: 'Alice' },
    });

    expect(result.conversationCount).toBe(2);
    expect(result.shardCount).toBe(1);
    expect(result.fileCount).toBe(2);

    const convs = JSON.parse(fs.readFileSync(path.join(officialDir, 'conversations.json'), 'utf8'));
    expect(convs.map(c => c.id)).toEqual(['c2', 'c1']);
    expect(convs[0].conversation_id).toBe('c2');

    expect(fs.readFileSync(path.join(officialDir, 'file_pdf1.dat'), 'utf8')).toBe('%PDF-1.4 test');
    expect(fs.readFileSync(path.join(officialDir, 'file_img2.dat'), 'utf8')).toBe('PNGDATA');

    const assetNames = JSON.parse(fs.readFileSync(path.join(officialDir, 'conversation_asset_file_names.json'), 'utf8'));
    expect(assetNames).toEqual({
      'file_pdf1.dat': 'doc.pdf',
      'file_img2.dat': 'hero.png',
    });

    const user = JSON.parse(fs.readFileSync(path.join(officialDir, 'user.json'), 'utf8'));
    expect(user.id).toBe('user-1');
    expect(user.email).toBe('a@b.com');

    const manifest = JSON.parse(fs.readFileSync(path.join(officialDir, 'export_manifest.json'), 'utf8'));
    expect(manifest.version).toBe(1);
    expect(manifest.manifest_file).toBe('export_manifest.json');
    expect(manifest.logical_files['conversations.json']).toEqual({
      files: ['conversations.json'],
      shard_count: 1,
      sharded: true,
    });
    expect(manifest.export_files.some(f => f.path === 'file_pdf1.dat')).toBe(true);
    expect(manifest.export_files.some(f => f.path === 'index.html')).toBe(true);
    expect(manifest.export_files.some(f => f.path === 'export_manifest.json')).toBe(false);
  });

  test('shards conversations when count exceeds 100', () => {
    const jsonDir = path.join(tmpDir, 'json');
    const officialDir = path.join(tmpDir, 'official');
    fs.mkdirSync(jsonDir, { recursive: true });

    for (let i = 0; i < 105; i++) {
      fs.writeFileSync(
        path.join(jsonDir, `conv_${i}.json`),
        JSON.stringify({ conversation_id: `id-${i}`, update_time: i, mapping: {} })
      );
    }

    const result = buildOfficialExport({ officialDir, jsonDir, filesDir: path.join(tmpDir, 'files') });
    expect(result.conversationCount).toBe(105);
    expect(result.shardCount).toBe(2);
    expect(fs.existsSync(path.join(officialDir, 'conversations-000.json'))).toBe(true);
    expect(fs.existsSync(path.join(officialDir, 'conversations-001.json'))).toBe(true);
    expect(fs.existsSync(path.join(officialDir, 'conversations.json'))).toBe(false);

    const manifest = JSON.parse(fs.readFileSync(path.join(officialDir, 'export_manifest.json'), 'utf8'));
    expect(manifest.logical_files['conversations.json']).toEqual({
      files: ['conversations-000.json', 'conversations-001.json'],
      shard_count: 2,
      sharded: true,
    });
  });

  test('copies library-files.json metadata and maps library filenames into conversation_asset_file_names.json', () => {
    const jsonDir = path.join(tmpDir, 'json');
    const filesDir = path.join(tmpDir, 'files');
    const officialDir = path.join(tmpDir, 'official');
    const libraryIndexFile = path.join(tmpDir, 'library-files.json');

    fs.mkdirSync(jsonDir, { recursive: true });
    fs.mkdirSync(filesDir, { recursive: true });
    fs.writeFileSync(path.join(filesDir, 'file_lib1.md'), Buffer.from('# Hello'));
    fs.writeFileSync(
      libraryIndexFile,
      JSON.stringify([
        { id: 'libfile_1', file_id: 'file_lib1', file_name: 'OLVASS_EL.md', mime_type: 'text/markdown' },
      ])
    );

    const result = buildOfficialExport({ officialDir, jsonDir, filesDir, libraryIndexFile });
    expect(result.fileCount).toBe(1);

    const libOut = JSON.parse(fs.readFileSync(path.join(officialDir, 'library_files.json'), 'utf8'));
    expect(libOut).toHaveLength(1);
    expect(libOut[0].file_name).toBe('OLVASS_EL.md');

    const assetNames = JSON.parse(fs.readFileSync(path.join(officialDir, 'conversation_asset_file_names.json'), 'utf8'));
    expect(assetNames['file_lib1.dat']).toBe('OLVASS_EL.md');
  });
});

describe('incremental sync (update_time change detection)', () => {
  test('marks existing conversations with _needsUpdate when update_time is newer', async () => {
    jest.resetModules();
    const tmp = makeTmpDir();
    const logSpy = jest.spyOn(console, 'log').mockImplementation();
    try {
      const { CONFIG, initPaths } = require('../../lib/config');
      CONFIG.outputDir = tmp;
      CONFIG.throttleMs = 0;
      CONFIG.conversationsPerPage = 28;
      initPaths();

      const { fetchConversationListIncremental } = require('../../lib/api');
      const existingIndex = new Map([
        ['c-unchanged', { id: 'c-unchanged', title: 'Old', update_time: '2026-11-01T00:00:00Z' }],
        ['c-edited', { id: 'c-edited', title: 'Edited', update_time: '2026-11-01T00:00:00Z' }],
      ]);
      const progress = {
        indexingComplete: true,
        lastOffset: 28,
        downloadedIds: ['c-unchanged', 'c-edited'],
        projects: {},
        downloadedFileIds: [],
        failedFileIds: {},
      };

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          items: [
            { id: 'c-edited', title: 'Edited v2', update_time: '2026-12-10T09:00:00Z' },
            { id: 'c-unchanged', title: 'Old', update_time: '2026-11-01T00:00:00Z' },
          ],
          total: 2,
          limit: 28,
          offset: 0,
        }),
      });

      await fetchConversationListIncremental('token', existingIndex, progress);

      expect(existingIndex.get('c-edited')._needsUpdate).toBe(true);
      expect(existingIndex.get('c-edited').title).toBe('Edited v2');
      expect(existingIndex.get('c-unchanged')._needsUpdate).toBeUndefined();
    } finally {
      logSpy.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
