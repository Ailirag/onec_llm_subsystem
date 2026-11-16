// Synthetic contract-review agent: no corporate prompts, keys or documents.
export function openwebui(req, res, url, json) {
  if (!url.pathname.startsWith('/owui/')) return false;
  if (req.method !== 'GET') {
    json(res, 405, { detail: 'read only' });
    return true;
  }
  if (req.headers.authorization !== 'Bearer test-owui-key') {
    json(res, 403, { detail: 'test authorization denied' });
    return true;
  }
  const path = url.pathname.slice('/owui'.length);
  const id = url.searchParams.get('id') || 'contract-review';
  if (path === '/api/v1/models/model') {
    json(res, 200, {
      id, name: 'Проверка договоров (модельный стенд)', is_active: true,
      params: id === 'hidden-system' ? {} : {
        system: 'Проверь договор по переданным материалам. Отдели факты от недостающих сведений.',
      },
      meta: {
        toolIds: ['server:mcp:contracts'],
        skillIds: id === 'contract-review'
          ? ['imported-skill', 'contract-checklist']
          : [id === 'multifile' ? 'multifile' : 'contract-checklist'],
      },
    });
  } else if (path === '/api/v1/tools/') {
    json(res, 200, [{ id: 'server:mcp:contracts', name: 'Материалы договора' }]);
  } else if (path.startsWith('/api/v1/skills/id/')) {
    const skillId = path.split('/')[5];
    if (skillId === 'imported-skill') {
      json(res, 404, { detail: 'Skill not found' });
    } else if (path.endsWith('/files')) {
      json(res, 200, { version_id: 'rev1', files: skillId === 'multifile'
        ? [{ path: 'SKILL.md' }, { path: 'references/rules.md' }]
        : [{ path: 'SKILL.md' }] });
    } else {
      json(res, 200, { id: skillId, name: 'Порядок проверки договора', is_active: true,
        version_id: 'rev1', content: '# Проверка договора\nOWUI_SKILL_MARKER\nСверь стороны, предмет и сроки. Укажи отсутствующие сведения.' });
    }
  } else if (path === '/api/v1/prompts/id/contract-summary') {
    json(res, 200, { id: 'contract-summary', name: 'Краткий итог проверки',
      content: 'Составь сводку по договору {{contract_text}}.' });
  } else {
    json(res, 404, { detail: 'not found' });
  }
  return true;
}
