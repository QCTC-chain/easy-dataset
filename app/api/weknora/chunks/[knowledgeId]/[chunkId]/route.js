import { NextResponse } from 'next/server';
import { updateChunk, deleteChunk } from '@/lib/weknora/client';

/**
 * 转发更新 WeKnora 分块内容, 版本冲突时透传上游 409
 * @param {Request} request
 * @param {Object} context
 * @param {Object} context.params
 * @returns {Promise<Response>}
 */
export async function PUT(request, { params }) {
  try {
    const { knowledgeId, chunkId } = params;
    if (!knowledgeId || !chunkId) {
      return NextResponse.json({ error: 'Missing knowledge ID or chunk ID' }, { status: 400 });
    }
    const { content, expected_revision: expectedRevision } = await request.json();
    return NextResponse.json(await updateChunk(knowledgeId, chunkId, { content, expectedRevision }));
  } catch (error) {
    console.error('更新 WeKnora 分块出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}

/**
 * 转发删除 WeKnora 分块
 * @param {Request} request
 * @param {Object} context
 * @param {Object} context.params
 * @returns {Promise<Response>}
 */
export async function DELETE(request, { params }) {
  try {
    const { knowledgeId, chunkId } = params;
    if (!knowledgeId || !chunkId) {
      return NextResponse.json({ error: 'Missing knowledge ID or chunk ID' }, { status: 400 });
    }
    return NextResponse.json(await deleteChunk(knowledgeId, chunkId));
  } catch (error) {
    console.error('删除 WeKnora 分块出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}
