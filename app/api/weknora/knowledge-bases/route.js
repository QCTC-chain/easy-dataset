import { NextResponse } from 'next/server';
import { listKnowledgeBases } from '@/lib/weknora/client';

/**
 * 转发获取 WeKnora 知识库列表
 * @returns {Promise<Response>}
 */
export async function GET() {
  try {
    return NextResponse.json(await listKnowledgeBases());
  } catch (error) {
    console.error('获取 WeKnora 知识库列表出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}
