import { NextResponse } from 'next/server';
import { getConnection, saveConnection, clearConnection, testConnection } from '@/lib/weknora/client';

/**
 * 连接配置的对外形态, 不含任何凭据
 * @param {Object|null} config - WeknoraConfig 记录
 * @returns {Object}
 */
function toPublicConnection(config) {
  if (!config) {
    return { configured: false, baseUrl: '', authMode: 'password', email: '', hasCredential: false };
  }
  return {
    configured: true,
    baseUrl: config.baseUrl,
    authMode: config.authMode,
    email: config.email || '',
    hasCredential: Boolean(config.password || config.apiKey || config.token)
  };
}

/**
 * 读取当前 WeKnora 连接配置(不返回凭据)
 * @returns {Promise<Response>}
 */
export async function GET() {
  try {
    return NextResponse.json(toPublicConnection(await getConnection()));
  } catch (error) {
    console.error('读取 WeKnora 连接配置出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}

/**
 * 保存 WeKnora 连接配置: 先试连, 通过后才落库, 失败不覆盖已有配置
 * @param {Request} request
 * @returns {Promise<Response>}
 */
export async function POST(request) {
  try {
    const config = await request.json();
    await testConnection(config);
    const saved = await saveConnection(config);
    return NextResponse.json(toPublicConnection(saved));
  } catch (error) {
    console.error('保存 WeKnora 连接配置出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}

/**
 * 清除 WeKnora 连接配置
 * @returns {Promise<Response>}
 */
export async function DELETE() {
  try {
    await clearConnection();
    return NextResponse.json(toPublicConnection(null));
  } catch (error) {
    console.error('清除 WeKnora 连接配置出错:', String(error));
    return NextResponse.json({ error: String(error.message || error) }, { status: error.status || 500 });
  }
}

