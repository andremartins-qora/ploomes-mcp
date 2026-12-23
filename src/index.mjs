import express from 'express';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const PLOOMES_API_KEY = process.env.PLOOMES_API_KEY;
const PLOOMES_BASE = process.env.PLOOMES_BASE || 'https://api2.ploomes.com';
const PORT = process.env.PORT || 3000;
const MCP_SHARED_SECRET = process.env.MCP_SHARED_SECRET || '';

if (!PLOOMES_API_KEY) {
  console.error('FATAL: PLOOMES_API_KEY not set');
  process.exit(1);
}

async function ploomes(path, params = {}) {
  const url = new URL(PLOOMES_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  const r = await fetch(url, {
    headers: {
      'User-Key': PLOOMES_API_KEY,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Ploomes ${r.status} ${r.statusText}: ${txt.slice(0, 500)}`);
  try { return JSON.parse(txt); } catch { return { raw: txt }; }
}

const tx = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });

function buildServer() {
  const server = new McpServer({ name: 'ploomes', version: '1.0.0' });

  server.tool(
    'me',
    'Dados do usuário autenticado no Ploomes. Use para testar conexão.',
    {},
    async () => tx(await ploomes('/Self'))
  );

  server.tool(
    'list_deals',
    'Lista deals (oportunidades) do Ploomes. Use filtros OData.',
    {
      top: z.number().int().min(1).max(100).optional().describe('Quantos registros (default 50)'),
      filter: z.string().optional().describe('OData filter, ex: "StatusId eq 1 and StageId eq 100"'),
      orderby: z.string().optional().describe('ex: "CreateDate desc"'),
      expand: z.string().optional().describe('ex: "Contact,Stage,Owner"'),
      select: z.string().optional().describe('campos, ex: "Id,Title,Amount,StageId,LastUpdateDate"'),
    },
    async ({ top = 50, filter, orderby, expand, select }) => {
      const d = await ploomes('/Deals', {
        $top: top, $filter: filter, $orderby: orderby, $expand: expand, $select: select,
      });
      return tx(d.value || d);
    }
  );

  server.tool(
    'get_deal',
    'Busca um deal por Id com expansões opcionais.',
    {
      id: z.number().int().positive(),
      expand: z.string().optional().describe('ex: "Contact,Stage,Owner,Interactions"'),
    },
    async ({ id, expand }) => {
      const d = await ploomes(`/Deals(${id})`, { $expand: expand });
      return tx(d);
    }
  );

  server.tool(
    'list_deals_changed_since',
    'Deals cuja última atualização foi depois da data (ISO). Use para pegar "o que mudou na semana".',
    {
      since: z.string().describe('Data ISO, ex: "2026-12-16T00:00:00Z"'),
      top: z.number().int().min(1).max(100).optional(),
      expand: z.string().optional().describe('default "Stage,Contact,Owner"'),
    },
    async ({ since, top = 100, expand = 'Stage,Contact,Owner' }) => {
      const d = await ploomes('/Deals', {
        $top: top,
        $filter: `LastUpdateDate gt ${since}`,
        $orderby: 'LastUpdateDate desc',
        $expand: expand,
      });
      return tx(d.value || d);
    }
  );

  server.tool(
    'list_pipelines_and_stages',
    'Lista pipelines e todas as suas stages (funis de venda).',
    {},
    async () => {
      const [pipes, stages] = await Promise.all([
        ploomes('/Deals@Pipelines', { $top: 100 }),
        ploomes('/Deals@Stages', { $top: 200, $orderby: 'PipelineId,Order' }),
      ]);
      return tx({ pipelines: pipes.value || pipes, stages: stages.value || stages });
    }
  );

  server.tool(
    'list_contacts',
    'Lista contatos (pessoas e empresas).',
    {
      top: z.number().int().min(1).max(100).optional(),
      filter: z.string().optional().describe('ex: "TypeId eq 1" (1 pessoa, 2 empresa)'),
      search: z.string().optional().describe('substring do nome'),
      expand: z.string().optional(),
    },
    async ({ top = 50, filter, search, expand }) => {
      let f = filter || '';
      if (search) {
        const s = search.replace(/'/g, "''");
        f = f ? `${f} and contains(Name,'${s}')` : `contains(Name,'${s}')`;
      }
      const d = await ploomes('/Contacts', {
        $top: top, $filter: f || undefined, $expand: expand,
      });
      return tx(d.value || d);
    }
  );

  server.tool(
    'get_contact',
    'Busca contato por Id.',
    { id: z.number().int().positive(), expand: z.string().optional() },
    async ({ id, expand }) => tx(await ploomes(`/Contacts(${id})`, { $expand: expand }))
  );

  server.tool(
    'list_interactions',
    'Lista interações (notas, emails, chamadas) com filtros.',
    {
      top: z.number().int().min(1).max(100).optional(),
      filter: z.string().optional().describe('ex: "DealId eq 4812" ou "ContactId eq 5"'),
      orderby: z.string().optional(),
    },
    async ({ top = 50, filter, orderby = 'Date desc' }) => {
      const d = await ploomes('/InteractionRecords', {
        $top: top, $filter: filter, $orderby: orderby,
      });
      return tx(d.value || d);
    }
  );

  server.tool(
    'list_tasks',
    'Lista tarefas (atividades planejadas).',
    {
      top: z.number().int().min(1).max(100).optional(),
      filter: z.string().optional(),
      orderby: z.string().optional(),
    },
    async ({ top = 50, filter, orderby = 'Date asc' }) => {
      const d = await ploomes('/Tasks', {
        $top: top, $filter: filter, $orderby: orderby,
      });
      return tx(d.value || d);
    }
  );

  server.tool(
    'deals_summary_week',
    'Resumo da semana: deals por estágio movidos + criados + valor em pipeline.',
    {
      since: z.string().describe('Data ISO início da semana, ex: "2026-12-16T00:00:00Z"'),
    },
    async ({ since }) => {
      const [changed, created, open, stages] = await Promise.all([
        ploomes('/Deals', { $top: 100, $filter: `LastUpdateDate gt ${since}`, $expand: 'Stage' }),
        ploomes('/Deals', { $top: 100, $filter: `CreateDate gt ${since}`, $expand: 'Stage' }),
        ploomes('/Deals', { $top: 200, $filter: 'StatusId eq 1', $select: 'Id,Amount,StageId' }),
        ploomes('/Deals@Stages', { $top: 200 }),
      ]);
      const byStage = {};
      for (const d of (changed.value || [])) {
        const s = d.Stage?.Name || 'sem stage';
        byStage[s] = (byStage[s] || 0) + 1;
      }
      const totalPipeline = (open.value || []).reduce((a, d) => a + (d.Amount || 0), 0);
      return tx({
        week_since: since,
        changed_count: (changed.value || []).length,
        created_count: (created.value || []).length,
        changed_by_stage: byStage,
        open_count: (open.value || []).length,
        open_total_amount: totalPipeline,
      });
    }
  );

  return server;
}

const app = express();
app.use(express.json({ limit: '4mb' }));

app.get('/', (_req, res) => res.json({ ok: true, name: 'ploomes-mcp', version: '1.0.0' }));
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// MCP endpoint — stateless mode (sessionIdGenerator undefined)
app.all('/mcp', async (req, res) => {
  // Opcional: segredo compartilhado para proteger o endpoint público
  if (MCP_SHARED_SECRET) {
    const auth = req.header('authorization') || '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7) : req.header('x-mcp-secret') || '';
    if (given !== MCP_SHARED_SECRET) return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('MCP handler error:', e);
    if (!res.headersSent) res.status(500).json({ error: String(e.message || e) });
  }
});

app.listen(PORT, () => {
  console.log(`Ploomes MCP listening on:${PORT}`);
});
