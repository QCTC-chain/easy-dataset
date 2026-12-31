import { NextResponse } from 'next/server';
import { listChunks } from '@/lib/weknora/client';

/**
 * 转发获取 WeKnora 文档的分块列表, 透传 page/page_size 分页参数
 * @param {Request} request
 * @param {Object} context
 * @param {Object} context.params
 * @returns {Promise<Response>}
 */
export async function GET(request, { params }) {
  try {
    const { knowledgeId } = params;
    if (!knowledgeId) {
      return NextResponse.json({ error: 'Knowledge ID cannot be empty' }, { status: 400 });
    }
    const { searchParams } = new URL(request.url);
    const page = searchParams.get('page') || undefined;
    const pageSize = searchParams.get('page_size') || undefined;
    return NextResponse.json(await listChunks(knowledgeId, { page, pageSize }));
  } catch (error) {
    console.error('获取 WeKnora 分块列表出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}
