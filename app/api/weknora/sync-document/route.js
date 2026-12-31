import { NextResponse } from 'next/server';
import { db } from '@/lib/db/index';
import { saveChunks, deleteChunksByFileId } from '@/lib/db/chunks';
import path from 'path';

/**
 * 同步单个 WeKnora 文档到项目
 * 将 WeKnora 的文档和分块写入 easy-dataset 的 UploadFiles 和 Chunks 表,
 * 使其与本地上传的文件走完全相同的后续流程(重新分块/问题生成/数据集生成)。
 *
 * @param {Request} request
 * @param {Object} request.body
 * @param {string} request.body.projectId - 目标项目 ID
 * @param {Object} request.body.file - WeKnora 文档信息
 * @param {string} request.body.file.fileId - WeKnora knowledge id, 作为 fileId 保证重复同步时覆盖而非重复
 * @param {string} request.body.file.fileName - 文档标题
 * @param {string} request.body.file.fileExt - 文件类型
 * @param {number} request.body.file.size - 文件大小
 * @param {string} request.body.file.md5 - 文件哈希
 * @param {Array<{content: string, index: number}>} request.body.chunks - WeKnora 分块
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

    // 幂等: 以 WeKnora knowledge id 为 fileId, 重复同步覆盖旧数据
    await db.uploadFiles.upsert({
      where: { id: file.fileId },
      update: {
        projectId,
        fileName: file.fileName,
        fileExt: file.fileExt || 'md',
        size: file.size || 0,
        md5: file.md5 || ''
      },
      create: {
        id: file.fileId,
        projectId,
        fileName: file.fileName,
        fileExt: file.fileExt || 'md',
        path: `weknora://${file.fileId}`,
        size: file.size || 0,
        md5: file.md5 || ''
      }
    });

    await deleteChunksByFileId(projectId, file.fileId);

    const baseName = path.basename(file.fileName, path.extname(file.fileName));
    const chunkRows = validChunks.map((chunk, i) => ({
      projectId,
      name: `${baseName}-part-${i + 1}`,
      fileId: file.fileId,
      fileName: file.fileName,
      content: chunk.content,
      summary: `${file.fileName} WeKnora 分块 ${i + 1}/${validChunks.length}`,
      size: chunk.content.length,
      weknoraChunkId: chunk.id || null
    }));

    await saveChunks(chunkRows);

    return NextResponse.json({
      success: true,
      fileId: file.fileId,
      totalChunks: chunkRows.length
    });
  } catch (error) {
    console.error('WeKnora 文档同步出错:', String(error));
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
