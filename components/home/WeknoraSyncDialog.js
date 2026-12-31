'use client';

import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter } from 'next/navigation';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  Stepper,
  Step,
  StepLabel,
  Box,
  TextField,
  RadioGroup,
  FormControlLabel,
  Radio,
  FormControl,
  FormLabel,
  Alert,
  CircularProgress,
  List,
  ListItem,
  ListItemButton,
  Checkbox,
  ListItemText,
  Collapse,
  IconButton,
  Chip,
  LinearProgress,
  Typography,
  Select,
  MenuItem,
  Divider,
  Stack
} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';

const CONFIG_STORAGE_KEY = 'weknora-sync-config';

const formatFileSize = size => {
  if (!size) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};

/**
 * 从 WeKnora 同步数据向导
 * 流程: 连接 WeKnora → 选择知识库/文档(预览分块) → 选择目标项目并同步
 * 同步后文档进入项目的"文本处理"页, 与本地上传文件走相同后续流程。
 */
export default function WeknoraSyncDialog({ open, onClose }) {
  const { t } = useTranslation();
  const router = useRouter();

  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);

  // 连接配置
  const [baseUrl, setBaseUrl] = useState('http://localhost:8080');
  const [authMode, setAuthMode] = useState('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [token, setToken] = useState('');

  // 数据选择
  const [kbs, setKbs] = useState([]);
  const [kbDocs, setKbDocs] = useState({}); // kbId -> docs (含 chunkCount)
  const [expandedKb, setExpandedKb] = useState(null);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [selectedDocs, setSelectedDocs] = useState([]); // [{kbId, kbName, doc}]
  const [preview, setPreview] = useState(null); // {doc, chunks, loading}
  const [previewOpen, setPreviewOpen] = useState(false);

  // 目标与同步
  const [targetMode, setTargetMode] = useState('new');
  const [newProject, setNewProject] = useState({ name: '', description: '' });
  const [projects, setProjects] = useState([]);
  const [existingProjectId, setExistingProjectId] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState({ done: 0, total: 0, current: '' });
  const [syncResult, setSyncResult] = useState(null); // {projectId, totalChunks}

  // 打开时恢复上次的连接配置
  useEffect(() => {
    if (open) {
      try {
        const saved = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || '{}');
        if (saved.baseUrl) setBaseUrl(saved.baseUrl);
        if (saved.authMode) setAuthMode(saved.authMode);
        if (saved.email) setEmail(saved.email);
        if (saved.apiKey) setApiKey(saved.apiKey);
        if (saved.token) setToken(saved.token);
        else if (sessionStorage.getItem('weknora-token')) setToken(sessionStorage.getItem('weknora-token'));
      } catch (e) {
        /* 忽略损坏的本地配置 */
      }
    }
  }, [open]);

  const resetAll = () => {
    setStep(0);
    setError('');
    setToken('');
    setKbs([]);
    setKbDocs({});
    setExpandedKb(null);
    setSelectedDocs([]);
    setPreviewOpen(false);
    setSyncing(false);
    setSyncProgress({ done: 0, total: 0, current: '' });
    setSyncResult(null);
  };

  const handleClose = () => {
    onClose();
    // 同步完成后关闭即重置, 保留连接配置
    if (syncResult) resetAll();
  };

  /** WeKnora API 请求封装 */
  const wkFetch = useCallback(
    async (path, options = {}) => {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      if (authMode === 'apikey') {
        headers['X-API-Key'] = apiKey;
      } else {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || body.message || `${res.status} ${res.statusText}`);
      }
      return res.json();
    },
    [baseUrl, authMode, apiKey, token]
  );

  /** WeKnora 文档列表 */
  const fetchKbDocs = useCallback(
    async (kbId) => {
      const res = await wkFetch(`/api/v1/knowledge-bases/${kbId}/knowledge?page=1&page_size=100`);
      const docs = (res.data || []).filter(doc => doc.parse_status === 'completed');
      // 拉取每个文档的分块数
      const withCounts = await Promise.all(
        docs.map(async doc => {
          try {
            const chunksRes = await wkFetch(
              `/api/v1/chunks/${doc.id}?page=1&page_size=1`
            );
            return { ...doc, chunkCount: chunksRes.total || 0 };
          } catch (e) {
            return { ...doc, chunkCount: null };
          }
        })
      );
      return withCounts;
    },
    [wkFetch]
  );

  /** 步骤 0: 测试连接 */
  const handleConnect = async () => {
    setError('');
    setConnecting(true);
    try {
      let newToken = token;
      if (authMode === 'password') {
        const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.message || t('weknora.error.loginFailed'));
        }
        newToken = data.token;
        setToken(newToken);
      }

      // 供文本处理页的“同步回 WeKnora”复用
      if (authMode === 'password') {
        sessionStorage.setItem('weknora-token', newToken);
      }

      const bearer = authMode === 'password' ? newToken : token;
      const headers =
        authMode === 'apikey'
          ? { 'X-API-Key': apiKey }
          : { Authorization: `Bearer ${bearer}` };
      const res = await fetch(`${baseUrl}/api/v1/knowledge-bases`, { headers });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const data = await res.json();
      setKbs(data.data || []);

      localStorage.setItem(
        CONFIG_STORAGE_KEY,
        JSON.stringify({
          baseUrl,
          authMode,
          email,
          apiKey: authMode === 'apikey' ? apiKey : '',
          token: authMode === 'token' ? token : ''
        })
      );
      setStep(1);
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setConnecting(false);
    }
  };

  /** 步骤 1: 展开/收起知识库 */
  const handleToggleKb = async (kb) => {
    setError('');
    if (expandedKb === kb.id) {
      setExpandedKb(null);
      return;
    }
    setExpandedKb(kb.id);
    if (!kbDocs[kb.id]) {
      setLoadingDocs(true);
      try {
        const docs = await fetchKbDocs(kb.id);
        setKbDocs(prev => ({ ...prev, [kb.id]: docs }));
      } catch (e) {
        setError(String(e.message || e));
        setExpandedKb(null);
      } finally {
        setLoadingDocs(false);
      }
    }
  };

  const toggleDoc = (kb, doc) => {
    setSelectedDocs(prev => {
      const exists = prev.find(item => item.doc.id === doc.id);
      if (exists) {
        return prev.filter(item => item.doc.id !== doc.id);
      }
      return [...prev, { kbId: kb.id, kbName: kb.name, doc }];
    });
  };

  const toggleAllKbDocs = (kb, docs) => {
    const allSelected = docs.every(doc => selectedDocs.some(item => item.doc.id === doc.id));
    setSelectedDocs(prev => {
      const others = prev.filter(item => item.kbId !== kb.id);
      if (allSelected) return others;
      return [...others, ...docs.map(doc => ({ kbId: kb.id, kbName: kb.name, doc }))];
    });
  };

  /** 分块预览 */
  const handlePreview = async (doc) => {
    setPreviewOpen(true);
    setPreview({ doc, chunks: [], loading: true });
    try {
      const res = await wkFetch(`/api/v1/chunks/${doc.id}?page=1&page_size=3`);
      setPreview({ doc, chunks: res.data || [], loading: false });
    } catch (e) {
      setPreview({ doc, chunks: [], loading: false, error: String(e.message || e) });
    }
  };

  /** 步骤 2: 进入目标选择 */
  const handleToTarget = async () => {
    setError('');
    try {
      const res = await fetch('/api/projects');
      const data = await res.json();
      setProjects(Array.isArray(data) ? data : []);
    } catch (e) {
      /* 项目列表加载失败不阻塞, 仅影响"现有项目"选项 */
    }
    const firstName = selectedDocs[0]?.kbName || '';
    setNewProject(prev => ({
      ...prev,
      name: prev.name || (firstName ? `${firstName}` : '')
    }));
    setStep(2);
  };

  /** 执行同步: 逐文档拉取全部分块并写入项目 */
  const handleSync = async () => {
    setError('');
    let projectId = existingProjectId;
    try {
      if (targetMode === 'new') {
        const res = await fetch('/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: newProject.name,
            description: newProject.description || `从 WeKnora 同步: ${selectedDocs[0]?.kbName || ''}`
          })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('weknora.error.createProject'));
        }
        const project = await res.json();
        projectId = project.id;
      }

      setSyncing(true);
      setSyncProgress({ done: 0, total: selectedDocs.length, current: '' });

      let totalChunks = 0;
      for (let i = 0; i < selectedDocs.length; i++) {
        const { doc } = selectedDocs[i];
        setSyncProgress(p => ({ ...p, current: doc.title || doc.file_name }));

        // 拉取该文档全部分块
        let chunks = [];
        let page = 1;
        const pageSize = 100;
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const res = await wkFetch(
            `/api/v1/chunks/${doc.id}?page=${page}&page_size=${pageSize}`
          );
          chunks.push(...(res.data || []));
          if (chunks.length >= (res.total || 0) || !res.data?.length) break;
          page += 1;
        }

        // 写入项目
        const syncRes = await fetch('/api/weknora/sync-document', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId,
            file: {
              fileId: doc.id,
              fileName: doc.title || doc.file_name,
              fileExt: doc.file_type || 'md',
              size: doc.file_size || 0,
              md5: doc.file_hash || ''
            },
            chunks: chunks.map(c => ({ content: c.content, index: c.chunk_index, id: c.id }))
          })
        });
        if (!syncRes.ok) {
          const data = await syncRes.json().catch(() => ({}));
          throw new Error(data.error || `${t('weknora.error.syncDoc')}: ${doc.title}`);
        }
        const syncData = await syncRes.json();
        totalChunks += syncData.totalChunks || 0;
        setSyncProgress(p => ({ ...p, done: i + 1 }));
      }

      setSyncResult({ projectId, totalChunks });
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setSyncing(false);
    }
  };

  const canNextFromTarget =
    targetMode === 'new' ? newProject.name.trim().length > 0 : existingProjectId !== '';

  return (
    <>
      <Dialog open={open} onClose={handleClose} maxWidth="md" fullWidth>
        <DialogTitle>{t('weknora.title')}</DialogTitle>
        <DialogContent dividers>
          <Stepper activeStep={step} sx={{ mb: 3 }}>
            <Step>
              <StepLabel>{t('weknora.step.connect')}</StepLabel>
            </Step>
            <Step>
              <StepLabel>{t('weknora.step.select')}</StepLabel>
            </Step>
            <Step>
              <StepLabel>{t('weknora.step.target')}</StepLabel>
            </Step>
          </Stepper>

          {error && (
            <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>
              {error}
            </Alert>
          )}

          {/* 步骤 0: 连接 */}
          {step === 0 && (
            <Stack spacing={2} sx={{ maxWidth: 480, mx: 'auto', py: 1 }}>
              <TextField
                label={t('weknora.baseUrl')}
                value={baseUrl}
                onChange={e => setBaseUrl(e.target.value)}
                size="small"
                placeholder="http://localhost:8080"
              />
              <FormControl>
                <FormLabel>{t('weknora.authMode')}</FormLabel>
                <RadioGroup
                  row
                  value={authMode}
                  onChange={e => setAuthMode(e.target.value)}
                >
                  <FormControlLabel value="password" control={<Radio />} label={t('weknora.authPassword')} />
                  <FormControlLabel value="apikey" control={<Radio />} label={t('weknora.authApiKey')} />
                  <FormControlLabel value="token" control={<Radio />} label={t('weknora.authToken')} />
                </RadioGroup>
              </FormControl>
              {authMode === 'password' ? (
                <>
                  <TextField
                    label={t('weknora.email')}
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    size="small"
                  />
                  <TextField
                    label={t('weknora.password')}
                    type="password"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    size="small"
                  />
                </>
              ) : (
                <TextField
                  label={authMode === 'apikey' ? 'API Key' : t('weknora.tokenLabel')}
                  value={authMode === 'apikey' ? apiKey : token}
                  onChange={e => (authMode === 'apikey' ? setApiKey(e.target.value) : setToken(e.target.value))}
                  size="small"
                  multiline
                />
              )}
            </Stack>
          )}

          {/* 步骤 1: 选择知识库与文档 */}
          {step === 1 && (
            <Box>
              <List dense sx={{ maxHeight: 420, overflow: 'auto' }}>
                {kbs.map(kb => {
                  const docs = kbDocs[kb.id] || [];
                  const selectedInKb = selectedDocs.filter(item => item.kbId === kb.id).length;
                  return (
                    <Box key={kb.id} component="li">
                      <ListItemButton onClick={() => handleToggleKb(kb)}>
                        <Checkbox
                          edge="start"
                          checked={docs.length > 0 && selectedInKb === docs.length}
                          indeterminate={selectedInKb > 0 && selectedInKb < docs.length}
                          onClick={e => {
                            e.stopPropagation();
                            if (docs.length > 0) toggleAllKbDocs(kb, docs);
                          }}
                        />
                        <ListItemText
                          primary={kb.name}
                          secondary={kb.description || `${t('weknora.knowledgeBase')} ${kb.id.slice(0, 8)}`}
                        />
                        {docs.length > 0 && (
                          <Chip
                            size="small"
                            label={`${selectedInKb}/${docs.length} ${t('weknora.docs')}`}
                            sx={{ mr: 1 }}
                          />
                        )}
                        {expandedKb === kb.id ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                      </ListItemButton>
                      <Collapse in={expandedKb === kb.id} timeout="auto" unmountOnExit>
                        {loadingDocs && !kbDocs[kb.id] ? (
                          <Box sx={{ py: 2, pl: 6 }}>
                            <CircularProgress size={20} />
                          </Box>
                        ) : (
                          <List dense disablePadding sx={{ pl: 4 }}>
                            {docs.length === 0 && (
                              <ListItem>
                                <ListItemText secondary={t('weknora.noDocs')} />
                              </ListItem>
                            )}
                            {docs.map(doc => {
                              const checked = selectedDocs.some(item => item.doc.id === doc.id);
                              return (
                                <ListItem
                                  key={doc.id}
                                  secondaryAction={
                                    <Stack direction="row" spacing={1} alignItems="center">
                                      <Chip size="small" label={doc.file_type} />
                                      <Chip
                                        size="small"
                                        label={
                                          doc.chunkCount != null
                                            ? `${doc.chunkCount} ${t('weknora.chunks')}`
                                            : '-'
                                        }
                                      />
                                      <IconButton
                                        size="small"
                                        onClick={() => handlePreview(doc)}
                                        title={t('weknora.preview')}
                                      >
                                        <VisibilityOutlinedIcon fontSize="small" />
                                      </IconButton>
                                    </Stack>
                                  }
                                >
                                  <Checkbox
                                    edge="start"
                                    checked={checked}
                                    onChange={() => toggleDoc(kb, doc)}
                                  />
                                  <ListItemText
                                    primary={doc.title || doc.file_name}
                                    secondary={formatFileSize(doc.file_size || 0)}
                                  />
                                </ListItem>
                              );
                            })}
                          </List>
                        )}
                      </Collapse>
                    </Box>
                  );
                })}
              </List>
            </Box>
          )}

          {/* 步骤 2: 目标与同步 */}
          {step === 2 && (
            <Stack spacing={2}>
              {!syncResult && (
                <>
                  <Typography variant="body2" color="text.secondary">
                    {t('weknora.selectedSummary', {
                      docs: selectedDocs.length,
                      chunks: selectedDocs.reduce((sum, item) => sum + (item.doc.chunkCount || 0), 0)
                    })}
                  </Typography>
                  <FormControl>
                    <FormLabel>{t('weknora.target')}</FormLabel>
                    <RadioGroup
                      value={targetMode}
                      onChange={e => setTargetMode(e.target.value)}
                    >
                      <FormControlLabel value="new" control={<Radio />} label={t('weknora.targetNew')} />
                      <FormControlLabel
                        value="existing"
                        control={<Radio />}
                        label={t('weknora.targetExisting')}
                      />
                    </RadioGroup>
                  </FormControl>
                  {targetMode === 'new' ? (
                    <Stack spacing={2}>
                      <TextField
                        label={t('weknora.projectName')}
                        value={newProject.name}
                        onChange={e => setNewProject(p => ({ ...p, name: e.target.value }))}
                        size="small"
                      />
                      <TextField
                        label={t('weknora.projectDesc')}
                        value={newProject.description}
                        onChange={e => setNewProject(p => ({ ...p, description: e.target.value }))}
                        size="small"
                        multiline
                        rows={2}
                      />
                    </Stack>
                  ) : (
                    <Select
                      value={existingProjectId}
                      onChange={e => setExistingProjectId(e.target.value)}
                      size="small"
                      displayEmpty
                    >
                      <MenuItem value="" disabled>
                        {t('weknora.chooseProject')}
                      </MenuItem>
                      {projects.map(p => (
                        <MenuItem key={p.id} value={p.id}>
                          {p.name}
                        </MenuItem>
                      ))}
                    </Select>
                  )}
                </>
              )}

              {syncing && (
                <Box>
                  <Typography variant="body2" gutterBottom>
                    {t('weknora.syncing', { current: syncProgress.current })}
                  </Typography>
                  <LinearProgress
                    variant="determinate"
                    value={syncProgress.total > 0 ? (syncProgress.done / syncProgress.total) * 100 : 0}
                  />
                  <Typography variant="caption" color="text.secondary">
                    {syncProgress.done}/{syncProgress.total}
                  </Typography>
                </Box>
              )}

              {syncResult && (
                <Stack spacing={1} alignItems="center" sx={{ py: 3 }}>
                  <CheckCircleIcon color="success" sx={{ fontSize: 48 }} />
                  <Typography>
                    {t('weknora.syncDone', {
                      docs: selectedDocs.length,
                      chunks: syncResult.totalChunks
                    })}
                  </Typography>
                </Stack>
              )}
            </Stack>
          )}
        </DialogContent>
        <DialogActions>
          {step === 0 && (
            <Box sx={{ width: '100%', display: 'flex', justifyContent: 'space-between' }}>
              <Button onClick={handleClose}>{t('common.cancel')}</Button>
              <Button
                variant="contained"
                onClick={handleConnect}
                disabled={connecting || !baseUrl}
                startIcon={connecting ? <CircularProgress size={16} /> : null}
              >
                {t('weknora.connect')}
              </Button>
            </Box>
          )}
          {step === 1 && (
            <Box sx={{ width: '100%', display: 'flex', justifyContent: 'space-between' }}>
              <Button onClick={() => setStep(0)}>{t('common.back')}</Button>
              <Button variant="contained" onClick={handleToTarget} disabled={selectedDocs.length === 0}>
                {t('common.next')} ({selectedDocs.length})
              </Button>
            </Box>
          )}
          {step === 2 && !syncResult && (
            <Box sx={{ width: '100%', display: 'flex', justifyContent: 'space-between' }}>
              <Button onClick={() => setStep(1)} disabled={syncing}>
                {t('common.back')}
              </Button>
              <Button variant="contained" onClick={handleSync} disabled={!canNextFromTarget || syncing}>
                {t('weknora.startSync')}
              </Button>
            </Box>
          )}
          {syncResult && (
            <Box sx={{ width: '100%', display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
              <Button onClick={handleClose}>{t('common.close')}</Button>
              <Button
                variant="contained"
                onClick={() => router.push(`/projects/${syncResult.projectId}/text-split`)}
              >
                {t('weknora.goToProject')}
              </Button>
            </Box>
          )}
        </DialogActions>
      </Dialog>

      {/* 分块预览 */}
      <Dialog open={previewOpen} onClose={() => setPreviewOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>
          {t('weknora.previewTitle', { name: preview?.doc?.title || preview?.doc?.file_name || '' })}
        </DialogTitle>
        <DialogContent dividers>
          {preview?.loading && <CircularProgress size={24} />}
          {preview?.error && <Alert severity="error">{preview.error}</Alert>}
          {preview?.chunks?.map((chunk, i) => (
            <Box key={chunk.id || i} sx={{ mb: 2 }}>
              <Typography variant="caption" color="text.secondary">
                {t('weknora.chunkN', { n: chunk.chunk_index })}
              </Typography>
              <Typography
                variant="body2"
                sx={{
                  whiteSpace: 'pre-wrap',
                  maxHeight: 120,
                  overflow: 'hidden',
                  bgcolor: 'action.hover',
                  p: 1,
                  borderRadius: 1
                }}
              >
                {chunk.content}
              </Typography>
              <Divider sx={{ mt: 1 }} />
            </Box>
          ))}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPreviewOpen(false)}>{t('common.close')}</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
