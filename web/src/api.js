async function req(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `${res.status} ${res.statusText}`), { status: res.status, data });
  return data;
}

export const api = {
  config: () => req('GET', '/api/config'),
  setRoot: (manualRoot, force = false) => req('PUT', '/api/config', { manualRoot, force }),
  folders: (path) => req('GET', '/api/folders' + (path ? '?path=' + encodeURIComponent(path) : '')),
  pickFolder: (start) => req('POST', '/api/pick-folder', { start }), // → { path }, null = cancelled
  update: () => req('GET', '/api/update'), // null = not started by Kitlog.exe
  updateDo: (command) => req('POST', `/api/update/${command}`, {}), // check | install | cancel
  scan: (dir) => req('GET', '/api/import/scan' + (dir ? '?dir=' + encodeURIComponent(dir) : '')),
  importKit: (cand) => req('POST', '/api/import/kit', cand),
  kits: (params = {}) => req('GET', '/api/kits?' + new URLSearchParams(Object.entries(params).filter(([, v]) => v))),
  kit: (id) => req('GET', `/api/kits/${id}`),
  updateKit: (id, patch) => req('PATCH', `/api/kits/${id}`, patch),
  deleteKit: (id) => req('DELETE', `/api/kits/${id}`),
  opened: (id) => req('POST', `/api/kits/${id}/opened`),
  splitKit: (id, documentIds, name) => req('POST', `/api/kits/${id}/split`, { documentIds, name }),
  reorderDocuments: (id, documentIds) => req('PUT', `/api/kits/${id}/document-order`, { documentIds }),
  updateDocument: (id, patch) => req('PATCH', `/api/documents/${id}`, patch),
  setPageRole: (pageId, role) => req('PATCH', `/api/pages/${pageId}`, { role }),
  setPageRoles: (kitId, pages) => req('PUT', `/api/kits/${kitId}/page-roles`, { pages }),
  validateResult: (kitId, kind, json) => req('POST', `/api/kits/${kitId}/validate/${kind}`, { json }),
  importDecals: (kitId, json) => req('POST', `/api/kits/${kitId}/decals/import`, { json }),
  decals: (kitId) => req('GET', `/api/kits/${kitId}/decals`),
  reviewDecals: (kitId) => req('POST', `/api/kits/${kitId}/decals/review`),
  addDecal: (pageId, d) => req('POST', `/api/pages/${pageId}/decals`, d),
  updateDecal: (id, patch) => req('PATCH', `/api/decals/${id}`, patch),
  deleteDecal: (id) => req('DELETE', `/api/decals/${id}`),
  setDecalProgress: (id, done) => req('PUT', `/api/decals/${id}/progress`, { done }),
  addMark: (pageId, m) => req('POST', `/api/pages/${pageId}/marks`, m),
  deleteMark: (id) => req('DELETE', `/api/marks/${id}`),
  importParts: (kitId, json) => req('POST', `/api/kits/${kitId}/parts/import`, { json }),
  parts: (kitId) => req('GET', `/api/kits/${kitId}/parts`),
  reviewParts: (kitId) => req('POST', `/api/kits/${kitId}/parts/review`),
  setStepDone: (id, completed) => req('PUT', `/api/steps/${id}/progress`, { completed }),
  updateStep: (id, patch) => req('PATCH', `/api/steps/${id}`, patch),
  deleteStep: (id) => req('DELETE', `/api/steps/${id}`),
  setPartNote: (runnerId, partNo, status) => req('PUT', `/api/runners/${runnerId}/parts/${partNo}`, { status }),
  addPartSpot: (pageId, spot) => req('POST', `/api/pages/${pageId}/part-spots`, spot),
  movePartSpot: (id, xy) => req('PATCH', `/api/part-spots/${id}`, xy),
  deletePartSpot: (id) => req('DELETE', `/api/part-spots/${id}`),
  confirmRunner: (runnerId, max) => req('PUT', `/api/runners/${runnerId}/confirm`, { max }),
  markDone: (kitId, what) => req('POST', `/api/kits/${kitId}/mark-done`, what), // { steps, decals } → { kit, steps, decals, undo }
  undoMarkDone: (kitId, undo) => req('POST', `/api/kits/${kitId}/mark-done/undo`, { undo }),
  exportShare: (kitId) => req('GET', `/api/kits/${kitId}/share`),
  previewShare: (kitId, share) => req('POST', `/api/kits/${kitId}/share/preview`, { share }),
  importShare: (kitId, share) => req('POST', `/api/kits/${kitId}/share/import`, { share }),
  shareZipInfo: (kitId) => req('GET', `/api/kits/${kitId}/share-zip/info`),
  shareZipUrl: (kitId) => `/api/kits/${kitId}/share-zip`,
  newFromShare: async (file) => {
    const res = await fetch('/api/share/new-kit', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
    return data;
  },
  aiStatus: () => req('GET', '/api/ai/status'),
  aiJobs: (kitId) => req('GET', '/api/ai/jobs' + (kitId ? `?kitId=${kitId}` : '')),
  enqueueAi: (kitIds, options) => req('POST', '/api/ai/jobs', { kitIds, options }),
  cancelAi: (jobId) => req('POST', `/api/ai/jobs/${jobId}/cancel`),
  mergeKit: (id, targetKitId) => req('POST', `/api/kits/${id}/merge-into`, { targetKitId }),
  bulkDelete: (kitIds) => req('POST', '/api/kits/bulk-delete', { kitIds }),
  bulk: (kitIds, change) => req('POST', '/api/kits/bulk', { kitIds, ...change }),
  taxonomy: () => req('GET', '/api/taxonomy'),
  renameEntity: (kind, id, name) => req('PATCH', `/api/taxonomy/${kind}/${id}`, { name }),
  deleteEntity: (kind, id) => req('DELETE', `/api/taxonomy/${kind}/${id}`),
};

export const BUILD_LABEL = { incomplete: '미완성', complete: '완성' };
export const SCAN_LABEL = { pending: '스캔 대기', done: '스캔 완료' };
export const PARSE_LABEL = { none: '미요청', requested: '분석 중', imported: '결과 등록', reviewed: '검수 완료', failed: '실패' };

export const JOB_LABEL = { queued: '대기 중', running: '분석 중', done: '끝', failed: '실패', cancelled: '취소됨' };

export const KIND_LABEL = { manufacturer: '제조사', series: '작품', tag: '태그' };

export const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)}MB`;
