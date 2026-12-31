'use client';

import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Box,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  Alert,
  CircularProgress,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Checkbox,
  Chip,
  LinearProgress,
  Typography,
  Stack,
  Paper
} from '@mui/material';
import CloudSyncIcon from '@mui/icons-material/CloudSync';

const CONFIG_STORAGE_KEY = 'weknora-sync-config';

/**
 * 状态分类: modified 本地已改 / unchanged 未变化 / gone WeKnora 已删除该分块 / local-only 本地新增 / remote-extra WeKnora 多余
 */
function buildDiff(localChunks, remoteChunks) {
  const remoteById = new Map(remoteChunks.map(c => [c.id, c]));
  const localByWeknoraId = new Map(
    localChunks.filter(c => c.weknoraChunkId).map(c => [c.weknoraChunkId, c])
  );

  const rows = [];
  for (const local of localChunks) {
    const remote = local.weknoraChunkId ? remoteById.get(local.weknoraChunkId) : null;
    if (!local.weknoraChunkId) {
      rows.push({ local, status: 'local-only' });
    } else if (!remote) {
      rows.push({ local, status: 'gone' });
    } else {
      const modified = (local.content || '') !== (remote.content || '');
      rows.push({ local, remote, status: modified ? 'modified' : 'unchanged' });
    }
  }
  for (const remote of remoteChunks) {
    if (!localByWeknoraId.has(remote.id)) {
      rows.push({ remote, status: 'remote-extra' });
    }
  }
  // 修改的在前, 未变化在后
  const order = { modified: 0, gone: 1, 'remote-extra': 2, 'local-only': 3, unchanged: 4 };
  return rows.sort((a, b) => order[a.status] - order[b.status]);
}

/**
 * 把本地编辑过的分块推送回 WeKnora
 * 数据来源: file.path 为 weknora://<knowledgeId> 的文件, 本地分块带 weknoraChunkId
 * 推送方式: PUT /api/v1/chunks/:knowledgeId/:chunkId { content, expected_revision }
 */
export default function WeknoraPushDialog({ open, onClose, projectId, file, onPushed }) {
  const { t } = useTranslation();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [rows, setRows] = useState([]);
  const [selected, setSelected] = useState(new Set());
  const [pushing, setPushing] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [result, setResult] = useState(null); // { pushed, failed }
  const [allowDelete, setAllowDelete] = useState(false);

  const knowledgeId = file?.path?.startsWith('weknora://') ? file.path.slice('weknora://'.length) : null;

  /** 从本地存储还原连接凭据 */
  const resolveAuth = useCallback(() => {
    let config = {};
    try {
      config = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || '{}');
    } catch (e) {
      /* ignore */
    }
    if (config.authMode === 'apikey' && config.apiKey) {
      return { baseUrl: config.baseUrl, headers: { 'X-API-Key': config.apiKey } };
    }
    const token = config.token || sessionStorage.getItem('weknora-token');
    if (token) {
      return { baseUrl: config.baseUrl, headers: { Authorization: `Bearer ${token}` } };
    }
    return null;
  }, []);

  const load = useCallback(async () => {
    setError('');
    setLoading(true);
    setRows([]);
    setSelected(new Set());
    setResult(null);
    try {
      const auth = resolveAuth();
      if (!auth) throw new Error(t('weknora.push.noAuth'));

      // 本地分块
      const localRes = await fetch(`/api/projects/${projectId}/chunks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ array: [file.id] })
      });
      const localChunks = await localRes.json();
      if (!Array.isArray(localChunks)) throw new Error(t('weknora.push.loadFailed'));

      // WeKnora 当前分块(含 content_revision)
      let remoteChunks = [];
      let page = 1;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const res = await fetch(
          `${auth.baseUrl}/api/v1/chunks/${knowledgeId}?page=${page}&page_size=100`,
          { headers: auth.headers }
        );
        if (!res.ok) throw new Error(`WeKnora ${res.status} ${res.statusText}`);
        const data = await res.json();
        remoteChunks.push(...(data.data || []));
        if (remoteChunks.length >= (data.total || 0) || !data.data?.length) break;
        page += 1;
      }

      const diffRows = buildDiff(localChunks, remoteChunks);
      setRows(diffRows);
      // 默认勾选: 本地已修改
      setSelected(new Set(diffRows.filter(r => r.status === 'modified').map(r => r.local.id)));
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setLoading(false);
    }
  }, [projectId, file, knowledgeId, resolveAuth, t]);

  useEffect(() => {
    if (open && knowledgeId) load();
  }, [open, knowledgeId, load]);

  const toggleRow = (id) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /** 执行推送 */
  const handlePush = async () => {
    setError('');
    setPushing(true);
    setProgress({ done: 0, total: selected.size });
    const pushed = { ok: 0, failed: [] };
    try {
      const auth = resolveAuth();

      // 更新本地已改分块
      const toUpdate = rows.filter(r => r.status === 'modified' && selected.has(r.local.id));
      for (const row of toUpdate) {
        const res = await fetch(
          `${auth.baseUrl}/api/v1/chunks/${knowledgeId}/${row.local.weknoraChunkId}`,
          {
            method: 'PUT',
            headers: { ...auth.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: row.local.content,
              expected_revision: row.remote.content_revision
            })
          }
        );
        if (res.ok) {
          pushed.ok += 1;
        } else {
          const body = await res.json().catch(() => ({}));
          pushed.failed.push({
            name: row.local.name,
            reason: res.status === 409 ? t('weknora.push.conflict') : body.error || res.statusText
          });
        }
        setProgress(p => ({ ...p, done: p.done + 1 }));
      }

      // 删除 WeKnora 多余分块(勾选 allowDelete 时)
      if (allowDelete) {
        const toDelete = rows.filter(r => r.status === 'remote-extra');
        for (const row of toDelete) {
          const res = await fetch(
            `${auth.baseUrl}/api/v1/chunks/${knowledgeId}/${row.remote.id}`,
            { method: 'DELETE', headers: auth.headers }
          );
          if (res.ok) pushed.ok += 1;
          else pushed.failed.push({ name: row.remote.id, reason: t('weknora.push.deleteFailed') });
          setProgress(p => ({ ...p, done: p.done + 1 }));
        }
      }

      setResult(pushed);
      if (onPushed) onPushed(pushed);
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setPushing(false);
    }
  };

  const statusChip = (status) => {
    const map = {
      modified: { label: t('weknora.push.modified'), color: 'warning' },
      unchanged: { label: t('weknora.push.unchanged'), color: 'default' },
      gone: { label: t('weknora.push.gone'), color: 'error' },
      'local-only': { label: t('weknora.push.localOnly'), color: 'info' },
      'remote-extra': { label: t('weknora.push.remoteExtra'), color: 'secondary' }
    };
    const cfg = map[status] || { label: status, color: 'default' };
    return <Chip size="small" color={cfg.color} label={cfg.label} />;
  };

  const hasRemoteExtra = rows.some(r => r.status === 'remote-extra');
  const pending = rows.filter(r => r.status === 'modified' && selected.has(r.local.id)).length;
  const pendingDeletes = allowDelete ? rows.filter(r => r.status === 'remote-extra').length : 0;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>
        {t('weknora.push.title', { name: file?.fileName || '' })}
      </DialogTitle>
      <DialogContent dividers>
        {error && (
          <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>
            {error}
          </Alert>
        )}

        {loading && (
          <Stack alignItems="center" sx={{ py: 4 }}>
            <CircularProgress size={28} />
          </Stack>
        )}

        {!loading && rows.length > 0 && (
          <>
            <Typography variant="body2" color="text.secondary" gutterBottom>
              {t('weknora.push.summary', {
                modified: rows.filter(r => r.status === 'modified').length,
                total: rows.length
              })}
            </Typography>
            <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 360 }}>
              <Table size="small" stickyHeader>
                <TableHead>
                  <TableRow>
                    <TableCell padding="checkbox" />
                    <TableCell>{t('weknora.push.colName')}</TableCell>
                    <TableCell>{t('weknora.push.colStatus')}</TableCell>
                    <TableCell>{t('weknora.push.colPreview')}</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {rows.map(row => {
                    const key = row.local?.id || `remote-${row.remote?.id}`;
                    const selectable = row.status === 'modified';
                    const checked = selectable && selected.has(row.local.id);
                    const preview = (row.local?.content || row.remote?.content || '').slice(0, 60);
                    return (
                      <TableRow key={key} hover>
                        <TableCell padding="checkbox">
                          {selectable && (
                            <Checkbox size="small" checked={checked} onChange={() => toggleRow(row.local.id)} />
                          )}
                        </TableCell>
                        <TableCell>{row.local?.name || '-'}</TableCell>
                        <TableCell>{statusChip(row.status)}</TableCell>
                        <TableCell>
                          <Typography variant="caption" sx={{ display: 'block', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {preview}
                          </Typography>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>

            {hasRemoteExtra && (
              <Typography variant="body2" sx={{ mt: 1 }}>
                <Checkbox
                  size="small"
                  checked={allowDelete}
                  onChange={e => setAllowDelete(e.target.checked)}
                />
                {t('weknora.push.allowDelete', { n: rows.filter(r => r.status === 'remote-extra').length })}
              </Typography>
            )}
          </>
        )}

        {pushing && (
          <Box sx={{ mt: 2 }}>
            <LinearProgress
              variant="determinate"
              value={progress.total > 0 ? (progress.done / progress.total) * 100 : 0}
            />
            <Typography variant="caption" color="text.secondary">
              {progress.done}/{progress.total}
            </Typography>
          </Box>
        )}

        {result && (
          <Alert severity={result.failed.length ? 'warning' : 'success'} sx={{ mt: 2 }}>
            {t('weknora.push.result', { ok: result.ok, failed: result.failed.length })}
            {result.failed.length > 0 && (
              <Typography variant="caption" component="div">
                {result.failed.map(f => `${f.name}: ${f.reason}`).join('; ')}
              </Typography>
            )}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={pushing}>
          {t('common.close')}
        </Button>
        {!result && (
          <Button
            variant="contained"
            startIcon={<CloudSyncIcon />}
            onClick={handlePush}
            disabled={loading || pushing || (pending === 0 && pendingDeletes === 0)}
          >
            {t('weknora.push.pushBtn', { n: pending + pendingDeletes })}
          </Button>
        )}
        {result && result.failed.length === 0 && <Button onClick={onClose}>{t('common.done')}</Button>}
        {result && result.failed.length > 0 && (
          <Button variant="contained" onClick={load}>
            {t('weknora.push.retry')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
