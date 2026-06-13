import React, { useState, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Database,
  Download,
  FileCode,
  HardDrive,
  Loader2,
  Shield,
  XCircle,
} from 'lucide-react';
import { User } from '@supabase/supabase-js';
import { supabase } from '../supabaseClient';

const PAGE_SIZE = 1000;

const BACKUP_TABLES = [
  { name: 'transactions', filterByUser: true },
  { name: 'accounts', filterByUser: true },
  { name: 'cards', filterByUser: true },
  { name: 'installments', filterByUser: true },
  { name: 'categories', filterByUser: true },
] as const;

type TableName = (typeof BACKUP_TABLES)[number]['name'];

interface TableExportResult {
  data: Record<string, unknown>[];
  error: string | null;
  skipped: boolean;
}

interface BackupPayload {
  exported_at: string;
  project: string;
  user: {
    id: string;
    email: string | undefined;
    created_at: string | undefined;
    last_sign_in_at: string | undefined;
  } | null;
  tables: Record<TableName, Record<string, unknown>[]>;
  meta: {
    errors: Partial<Record<TableName, string>>;
    record_counts: Record<TableName, number>;
  };
}

interface ExportStats {
  exportedAt: string;
  recordCounts: Record<TableName, number>;
  errors: Partial<Record<TableName, string>>;
  sizeBytes: number;
  sizeLabel: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isTableNotFoundError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('does not exist') ||
    lower.includes('could not find') ||
    lower.includes('relation') ||
    lower.includes('42p01')
  );
}

async function fetchAllTableRows(
  tableName: TableName,
  userId: string,
  filterByUser: boolean,
): Promise<TableExportResult> {
  console.log('Exportando tabela:', tableName);

  const allRows: Record<string, unknown>[] = [];
  let offset = 0;

  while (true) {
    let query = (supabase as any)
      .from(tableName)
      .select('*');

    if (filterByUser) {
      query = query.eq('user_id', userId);
    }

    const { data, error } = await query.range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      console.error(`Erro ao exportar tabela ${tableName}:`, error);
      return { data: allRows, error: error.message, skipped: false };
    }

    const rows = (data ?? []) as Record<string, unknown>[];
    allRows.push(...rows);

    if (rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  console.log(`Tabela ${tableName}: ${allRows.length} registros exportados`);
  return { data: allRows, error: null, skipped: false };
}

function buildBackupPayload(
  user: User | null,
  tableResults: Record<TableName, TableExportResult>,
): BackupPayload {
  const exportedAt = new Date().toISOString();

  const tables = {} as Record<TableName, Record<string, unknown>[]>;
  const recordCounts = {} as Record<TableName, number>;
  const errors: Partial<Record<TableName, string>> = {};

  for (const { name } of BACKUP_TABLES) {
    const result = tableResults[name];
    tables[name] = result.skipped ? [] : result.data;
    recordCounts[name] = result.skipped ? 0 : result.data.length;
    if (result.error) {
      errors[name] = result.error;
    }
  }

  return {
    exported_at: exportedAt,
    project: 'MoneyHub',
    user: user
      ? {
          id: user.id,
          email: user.email,
          created_at: user.created_at,
          last_sign_in_at: user.last_sign_in_at,
        }
      : null,
    tables,
    meta: {
      errors,
      record_counts: recordCounts,
    },
  };
}

function downloadJsonBackup(payload: BackupPayload): void {
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'moneyhub-backup.json';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const BackupPage: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copySuccess, setCopySuccess] = useState(false);
  const [exportingSchema, setExportingSchema] = useState(false);
  const [schemaExported, setSchemaExported] = useState(false);
  const [stats, setStats] = useState<ExportStats | null>(null);
  const [lastPayload, setLastPayload] = useState<BackupPayload | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const runExport = useCallback(async (): Promise<BackupPayload | null> => {
    setLoading(true);
    setGlobalError(null);
    setCopySuccess(false);

    try {
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser();

      if (authError) throw authError;
      if (!user) throw new Error('Usuário não autenticado. Faça login para exportar seus dados.');

      console.log('Iniciando backup para usuário:', user.id);

      const tableResults = {} as Record<TableName, TableExportResult>;

      for (const table of BACKUP_TABLES) {
        try {
          const result = await fetchAllTableRows(table.name, user.id, table.filterByUser);

          if (result.error && isTableNotFoundError(result.error)) {
            console.warn(`Tabela ${table.name} não encontrada — continuando exportação.`);
            tableResults[table.name] = {
              data: [],
              error: `Tabela não encontrada: ${result.error}`,
              skipped: true,
            };
          } else {
            tableResults[table.name] = result;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Erro desconhecido';
          console.error(`Falha inesperada na tabela ${table.name}:`, err);
          tableResults[table.name] = { data: [], error: message, skipped: false };
        }
      }

      const payload = buildBackupPayload(user, tableResults);
      const json = JSON.stringify(payload, null, 2);
      const sizeBytes = new Blob([json]).size;

      setLastPayload(payload);
      setStats({
        exportedAt: payload.exported_at,
        recordCounts: payload.meta.record_counts,
        errors: payload.meta.errors,
        sizeBytes,
        sizeLabel: formatBytes(sizeBytes),
      });

      console.log('Backup concluído:', payload.meta.record_counts);
      return payload;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao gerar backup';
      console.error('Erro global no backup:', err);
      setGlobalError(message);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const handleGenerateBackup = async () => {
    const payload = await runExport();
    if (payload) {
      downloadJsonBackup(payload);
    }
  };

  const handleCopyToClipboard = async () => {
    setCopying(true);
    setCopySuccess(false);

    try {
      let payload = lastPayload;
      if (!payload) {
        payload = await runExport();
      }
      if (!payload) return;

      const json = JSON.stringify(payload, null, 2);
      await navigator.clipboard.writeText(json);
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 3000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao copiar';
      setGlobalError(message);
    } finally {
      setCopying(false);
    }
  };

  const handleExportSchema = async () => {
    setExportingSchema(true);
    setSchemaExported(false);
    setGlobalError(null);

    try {
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser();

      if (authError) throw authError;
      if (!user) throw new Error('Usuário não autenticado.');

      console.log('Exportando estrutura do banco para usuário:', user.id);

      const schemaInfo: Record<string, unknown>[] = [];

      for (const table of BACKUP_TABLES) {
        console.log('Exportando estrutura da tabela:', table.name);
        try {
          // Fetch just first row to discover columns
          let query = (supabase as any).from(table.name).select('*');
          if (table.filterByUser) {
            query = query.eq('user_id', user.id);
          }
          const { data, error } = await query.limit(1);

          if (error) {
            console.warn(`Erro ao buscar estrutura de ${table.name}:`, error.message);
            schemaInfo.push({
              table: table.name,
              error: error.message,
              columns: [],
              record_count: 0,
              sample_row: null,
            });
            continue;
          }

          // Get total count
          let countQuery = (supabase as any)
            .from(table.name)
            .select('*', { count: 'exact', head: true });
          if (table.filterByUser) {
            countQuery = countQuery.eq('user_id', user.id);
          }
          const { count } = await countQuery;

          const rows = (data ?? []) as Record<string, unknown>[];
          const sampleRow = rows.length > 0 ? rows[0] : null;
          const columns = sampleRow
            ? Object.keys(sampleRow).map((key) => ({
                name: key,
                type: sampleRow[key] === null ? 'unknown' : typeof sampleRow[key],
                sample_value: sampleRow[key],
              }))
            : [];

          schemaInfo.push({
            table: table.name,
            columns: columns.map((c) => c.name),
            column_details: columns,
            record_count: count ?? rows.length,
            sample_row: sampleRow,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Erro desconhecido';
          console.error(`Falha ao exportar estrutura de ${table.name}:`, err);
          schemaInfo.push({
            table: table.name,
            error: message,
            columns: [],
            record_count: 0,
            sample_row: null,
          });
        }
      }

      const payload = {
        exported_at: new Date().toISOString(),
        project: 'MoneyHub',
        user_id: user.id,
        tables: schemaInfo,
      };

      const json = JSON.stringify(payload, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'schema-info.json';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      setSchemaExported(true);
      console.log('Estrutura exportada com sucesso:', payload);
      setTimeout(() => setSchemaExported(false), 4000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao exportar estrutura';
      setGlobalError(message);
    } finally {
      setExportingSchema(false);
    }
  };

  const totalRecords = stats
    ? Object.values(stats.recordCounts).reduce((sum, count) => sum + count, 0)
    : 0;

  const hasTableErrors = stats ? Object.keys(stats.errors).length > 0 : false;

  return (
    <div className="container mx-auto px-4 py-8 max-w-3xl space-y-6 text-white animate-fade-in-up">
      <div className="relative overflow-hidden rounded-xl bg-gradient-to-br from-gray-900 to-gray-800 border border-gray-700 p-6 shadow-2xl">
        <div className="absolute top-0 right-0 -mr-12 -mt-12 w-48 h-48 bg-amber-500/10 rounded-full blur-3xl opacity-50" />
        <div className="relative z-10 space-y-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-500/30">
              <Database className="w-6 h-6 text-amber-400" />
            </div>
            <div>
              <h1 className="text-xl font-semibold">Backup de Dados</h1>
              <p className="text-sm text-gray-400">Página administrativa temporária — somente leitura</p>
            </div>
          </div>

          <div className="flex items-start gap-2 rounded-lg bg-amber-500/10 border border-amber-500/20 px-4 py-3 text-sm text-amber-200">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <p>
              Esta página exporta apenas os dados do usuário autenticado. Nenhuma alteração é feita no banco
              de dados. Acesse via <code className="text-amber-100">/backup</code> enquanto o painel do
              Supabase estiver indisponível.
            </p>
          </div>
        </div>
      </div>

      <div className="rounded-xl bg-gray-900 border border-gray-800 p-6 space-y-5">
        <div className="flex items-center gap-2 text-sm text-gray-400">
          <Shield className="w-4 h-4 text-emerald-500" />
          <span>Operação segura: apenas SELECT — sem inserts, updates ou deletes</span>
        </div>

        <div className="flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            onClick={handleGenerateBackup}
            disabled={loading || copying}
            className="flex items-center justify-center gap-2 flex-1 px-5 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed font-medium transition-colors"
          >
            {loading ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                Exportando...
              </>
            ) : (
              <>
                <Download className="w-5 h-5" />
                Gerar Backup
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleCopyToClipboard}
            disabled={loading || copying}
            className="flex items-center justify-center gap-2 flex-1 px-5 py-3 rounded-xl bg-gray-800 hover:bg-gray-700 border border-gray-700 disabled:opacity-50 disabled:cursor-not-allowed font-medium transition-colors"
          >
            {copying ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                Copiando...
              </>
            ) : copySuccess ? (
              <>
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                Copiado!
              </>
            ) : (
              <>
                <ClipboardCopy className="w-5 h-5" />
                Copiar Backup para Área de Transferência
              </>
            )}
          </button>
        </div>

        <div className="pt-2 border-t border-gray-800">
          <button
            type="button"
            onClick={handleExportSchema}
            disabled={loading || copying || exportingSchema}
            className="flex items-center justify-center gap-2 w-full px-5 py-3 rounded-xl bg-violet-600/80 hover:bg-violet-500 border border-violet-500/30 disabled:opacity-50 disabled:cursor-not-allowed font-medium transition-colors"
          >
            {exportingSchema ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin" />
                Exportando Estrutura...
              </>
            ) : schemaExported ? (
              <>
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                Estrutura Exportada!
              </>
            ) : (
              <>
                <FileCode className="w-5 h-5" />
                Exportar Estrutura
              </>
            )}
          </button>
          <p className="text-xs text-gray-500 mt-2 text-center">
            Salva <code className="text-violet-300">schema-info.json</code> com nomes de tabelas,
            colunas, contagem de registros e exemplo da primeira linha de cada tabela.
          </p>
        </div>

        {globalError && (
          <div className="flex items-start gap-2 rounded-lg bg-red-500/10 border border-red-500/20 px-4 py-3 text-sm text-red-300">
            <XCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <p>{globalError}</p>
          </div>
        )}
      </div>

      {stats && (
        <div className="rounded-xl bg-gray-900 border border-gray-800 p-6 space-y-5">
          <div className="flex items-center gap-2">
            <HardDrive className="w-5 h-5 text-emerald-400" />
            <h2 className="font-semibold">Resumo da Exportação</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Horário</p>
              <p className="text-sm font-medium">
                {new Date(stats.exportedAt).toLocaleString('pt-BR')}
              </p>
            </div>
            <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Total de registros</p>
              <p className="text-sm font-medium">{totalRecords}</p>
            </div>
            <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Tamanho aproximado</p>
              <p className="text-sm font-medium">{stats.sizeLabel}</p>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-sm text-gray-400">Registros por tabela</p>
            <div className="rounded-lg border border-gray-800 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-800/60 text-gray-400 text-left">
                    <th className="px-4 py-2.5 font-medium">Tabela</th>
                    <th className="px-4 py-2.5 font-medium text-right">Registros</th>
                    <th className="px-4 py-2.5 font-medium text-right">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {BACKUP_TABLES.map(({ name }) => {
                    const count = stats.recordCounts[name];
                    const error = stats.errors[name];

                    return (
                      <tr key={name} className="border-t border-gray-800">
                        <td className="px-4 py-2.5 font-mono text-gray-300">{name}</td>
                        <td className="px-4 py-2.5 text-right">{count}</td>
                        <td className="px-4 py-2.5 text-right">
                          {error ? (
                            <span className="inline-flex items-center gap-1 text-amber-400 text-xs">
                              <AlertTriangle className="w-3 h-3" />
                              Erro
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-emerald-400 text-xs">
                              <CheckCircle2 className="w-3 h-3" />
                              OK
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {hasTableErrors && (
            <div className="space-y-2">
              <p className="text-sm text-gray-400">Detalhes dos erros</p>
              {Object.entries(stats.errors).map(([table, message]) => (
                <div
                  key={table}
                  className="rounded-lg bg-amber-500/5 border border-amber-500/20 px-4 py-2.5 text-xs text-amber-200 font-mono"
                >
                  <span className="text-amber-400">{table}:</span> {message}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default BackupPage;
