import { NextResponse } from 'next/server';
import { db } from '@/lib/db/index';
import { saveChunks, deleteChunksByFileId } from '@/lib/db/chunks';
import { getProjectRoot, ensureDir } from '@/lib/db/base';
import { downloadKnowledge } from '@/lib/weknora/client';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

/**
 * 同步单个 WeKnora 文档到项目
 * 下载 WeKnora 原始文件写入项目 files 目录(与本地上传文件完全同构),
 * 再把分块写入 Chunks 表, 使其走完全相同的后续流程
 * (预览/重新分块/问题生成/数据集生成)。
 *
 * @param {Request} request
 * @param {Object} request.body
 * @param {string} request.body.projectId - 目标项目 ID
 * @param {Object} request.body.file - WeKnora 文档信息
 * @param {string} request.body.file.fileId - WeKnora knowledge id, 作为 UploadFiles.id 保证重复同步时覆盖而非重复
 * @param {string} request.body.file.fileName - 文档标题
 * @param {string} request.body.file.fileExt - 文件类型
 * @param {string} request.body.chunks[].id - WeKnora 分块 id, 持久化为 weknoraChunkId 供回推定位
 * @param {Array<{content: string, index: number, id?: string}>} request.body.chunks - WeKnora 分块
 * @returns {Promise<Response>}
 */
export async function POST(request) {
  try {
    const { projectId, file, chunks } = await request.json();

    if (!projectId || !file?.fileId || !file?.fileName || !Array.isArray(chunks)) {
      return NextResponse.json({ error: 'Missing required parameters' }, { status: 400 });
    }

    const validChunks = chunks.filter(chunk => chunk.content && chunk.content.trim().length > 0);
    if (validChunks.length === 0) {
      return NextResponse.json({ error: 'No valid chunks to sync' }, { status: 400 });
    }

    // 下载原始文件并写入项目 files 目录, 与本地上传文件同构
    // (预览/重新分块/删除清理都按磁盘文件工作)
    const { buffer, filename } = await downloadKnowledge(file.fileId);
    const fileName = filename || file.fileName;
    const projectRoot = await getProjectRoot();
    const filesDir = path.join(projectRoot, projectId, 'files');
    await ensureDir(filesDir);
    const filePath = path.join(filesDir, fileName);
    fs.writeFileSync(filePath, buffer);
    const stats = fs.statSync(filePath);
    const md5 = crypto.createHash('md5').update(buffer).digest('hex');
    const fileExt = path.extname(fileName) || `.${file.fileExt || 'md'}`;

    // 幂等: 以 WeKnora knowledge id 为 UploadFiles.id, 重复同步覆盖旧数据
    await db.uploadFiles.upsert({
      where: { id: file.fileId },
      update: {
        projectId,
        fileName,
        fileExt,
        path: filesDir,
        size: stats.size,
        md5,
        weknoraKnowledgeId: file.fileId
      },
      create: {
        id: file.fileId,
        projectId,
        fileName,
        fileExt,
        path: filesDir,
        size: stats.size,
        md5,
        weknoraKnowledgeId: file.fileId
      }
    });

    await deleteChunksByFileId(projectId, file.fileId);

    const baseName = path.basename(fileName, path.extname(fileName));
    const chunkRows = validChunks.map((chunk, i) => ({
      projectId,
      name: `${baseName}-part-${i + 1}`,
      fileId: file.fileId,
      fileName,
      content: chunk.content,
      summary: `${fileName} WeKnora 分块 ${i + 1}/${validChunks.length}`,
      size: chunk.content.length,
      weknoraChunkId: chunk.id || null
    }));

    await saveChunks(chunkRows);

    return NextResponse.json({
      success: true,
      fileId: file.fileId,
      fileName,
      totalChunks: chunkRows.length
    });
  } catch (error) {
    console.error('WeKnora 文档同步出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}
