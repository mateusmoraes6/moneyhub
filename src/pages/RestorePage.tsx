import React, { useState, useRef, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileUp,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Shield,
  Upload,
  XCircle,
} from 'lucide-react';
import { supabase } from '../supabaseClient';

/**
 * Restore order — respects foreign keys:
 * accounts → cards → categories → installments → transactions
 */
const RESTORE_ORDER = [
  'accounts',
  'cards',
  'categories',
  'installments',
  'transactions',
] as const;

type TableName = (typeof RESTORE_ORDER)[number];

interface BackupFile {
  exported_at: string;
  project: string;
  user: {
    id: string;
    email?: string;
    created_at?: string;
    last_sign_in_at?: string;
  } | null;
  tables: Record<string, Record<string, unknown>[]>;
  meta?: {
    record_counts?: Record<string, number>;
    errors?: Record<string, string>;
  };
}

interface TableRestoreStatus {
  status: 'pending' | 'running' | 'success' | 'skipped' | 'error';
  inserted: number;
  skipped: number;
  total: number;
  error?: string;
}

type RestoreProgress = Record<TableName, TableRestoreStatus>;

const BATCH_SIZE = 100;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function initProgress(): RestoreProgress {
  const progress = {} as RestoreProgress;
  for (const table of RESTORE_ORDER) {
    progress[table] = { status: 'pending', inserted: 0, skipped: 0, total: 0 };
  }
  return progress;
}

const RestorePage: React.FC = () => {
  const [backupData, setBackupData] = useState<BackupFile | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileSize, setFileSize] = useState<number>(0);
  const [parseError, setParseError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [progress, setProgress] = useState<RestoreProgress>(initProgress());
  const [completed, setCompleted] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setParseError(null);
    setGlobalError(null);
    setCompleted(false);
    setProgress(initProgress());
    setFileName(file.name);
    setFileSize(file.size);

    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const json = JSON.parse(ev.target?.result as string) as BackupFile;

        // Basic validation
        if (!json.tables || typeof json.tables !== 'object') {
          throw new Error('Arquivo inválido: campo "tables" não encontrado.');
        }
        if (!json.user?.id) {
          throw new Error('Arquivo inválido: informações do usuário ausentes.');
        }

        console.log('Backup carregado:', {
          exported_at: json.exported_at,
          user_id: json.user.id,
          tables: Object.keys(json.tables),
        });

        setBackupData(json);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Erro ao ler arquivo';
        console.error('Erro ao parsear backup:', err);
        setParseError(message);
        setBackupData(null);
      }
    };
    reader.onerror = () => {
      setParseError('Erro ao ler o arquivo.');
      setBackupData(null);
    };
    reader.readAsText(file);
  }, []);

  const handleRestore = useCallback(async () => {
    if (!backupData) return;

    setRestoring(true);
    setCompleted(false);
    setGlobalError(null);

    try {
      // Verify current authenticated user
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser();

      if (authError) throw authError;
      if (!user) throw new Error('Usuário não autenticado. Faça login para restaurar dados.');

      // Security check: backup user must match authenticated user
      if (backupData.user?.id !== user.id) {
        throw new Error(
          `O backup pertence ao usuário ${backupData.user?.email ?? backupData.user?.id}, ` +
          `mas você está logado como ${user.email ?? user.id}. ` +
          `A restauração só é permitida para o mesmo usuário.`
        );
      }

      console.log('Iniciando restauração para usuário:', user.id);

      const newProgress = initProgress();

      for (const tableName of RESTORE_ORDER) {
        const rows = backupData.tables[tableName];

        if (!rows || !Array.isArray(rows) || rows.length === 0) {
          console.log(`Tabela ${tableName}: sem dados para restaurar — pulando`);
          newProgress[tableName] = {
            status: 'skipped',
            inserted: 0,
            skipped: 0,
            total: 0,
          };
          setProgress({ ...newProgress });
          continue;
        }

        newProgress[tableName] = {
          status: 'running',
          inserted: 0,
          skipped: 0,
          total: rows.length,
        };
        setProgress({ ...newProgress });

        console.log(`Restaurando tabela: ${tableName} (${rows.length} registros)`);

        try {
          let totalInserted = 0;
          let totalSkipped = 0;

          for (let i = 0; i < rows.length; i += BATCH_SIZE) {
            const batch = rows.slice(i, i + BATCH_SIZE).map((row) => {
              // Ensure user_id is set to current user
              const sanitized = { ...row };
              if ('user_id' in sanitized) {
                sanitized.user_id = user.id;
              }
              return sanitized;
            });

            const { data, error } = await (supabase as any)
              .from(tableName)
              .upsert(batch, {
                onConflict: 'id',
                ignoreDuplicates: true,
              })
              .select();

            if (error) {
              console.error(`Erro no batch ${i}-${i + batch.length} de ${tableName}:`, error);
              // Try individual inserts for failed batch
              for (const row of batch) {
                const { error: singleError } = await (supabase as any)
                  .from(tableName)
                  .upsert(row, { onConflict: 'id', ignoreDuplicates: true });

                if (singleError) {
                  console.warn(
                    `Registro ignorado em ${tableName} (id: ${(row as any).id}):`,
                    singleError.message
                  );
                  totalSkipped++;
                } else {
                  totalInserted++;
                }
              }
            } else {
              totalInserted += data?.length ?? batch.length;
            }

            // Update progress
            newProgress[tableName] = {
              status: 'running',
              inserted: totalInserted,
              skipped: totalSkipped,
              total: rows.length,
            };
            setProgress({ ...newProgress });
          }

          newProgress[tableName] = {
            status: 'success',
            inserted: totalInserted,
            skipped: totalSkipped,
            total: rows.length,
          };
          setProgress({ ...newProgress });

          console.log(
            `Tabela ${tableName}: ${totalInserted} inseridos, ${totalSkipped} ignorados`
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Erro desconhecido';
          console.error(`Falha ao restaurar tabela ${tableName}:`, err);
          newProgress[tableName] = {
            status: 'error',
            inserted: newProgress[tableName].inserted,
            skipped: newProgress[tableName].skipped,
            total: rows.length,
            error: message,
          };
          setProgress({ ...newProgress });
        }
      }

      setCompleted(true);
      console.log('Restauração concluída.');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao restaurar backup';
      console.error('Erro global na restauração:', err);
      setGlobalError(message);
    } finally {
      setRestoring(false);
    }
  }, [backupData]);

  const handleReset = () => {
    setBackupData(null);
    setFileName(null);
    setFileSize(0);
    setParseError(null);
    setCompleted(false);
    setGlobalError(null);
    setProgress(initProgress());
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const totalInserted = Object.values(progress).reduce((s, p) => s + p.inserted, 0);
  const totalSkipped = Object.values(progress).reduce((s, p) => s + p.skipped, 0);
  const totalRecords = backupData
    ? RESTORE_ORDER.reduce(
        (s, t) => s + (backupData.tables[t]?.length ?? 0),
        0
      )
    : 0;

  const statusIcon = (status: TableRestoreStatus['status']) => {
    switch (status) {
      case 'pending':
        return <div className="w-3 h-3 rounded-full bg-gray-600" />;
      case 'running':
        return <Loader2 className="w-3 h-3 animate-spin text-blue-400" />;
      case 'success':
        return <CheckCircle2 className="w-3 h-3 text-emerald-400" />;
      case 'skipped':
        return <div className="w-3 h-3 rounded-full bg-gray-500" />;
      case 'error':
        return <XCircle className="w-3 h-3 text-red-400" />;
    }
  };

  return (
    <div className="container mx-auto px-4 py-8 max-w-3xl space-y-6 text-white animate-fade-in-up">
      {/* Header */}
      <div className="relative overflow-hidden rounded-xl bg-gradient-to-br from-gray-900 to-gray-800 border border-gray-700 p-6 shadow-2xl">
        <div className="absolute top-0 left-0 -ml-12 -mt-12 w-48 h-48 bg-blue-500/10 rounded-full blur-3xl opacity-50" />
        <div className="relative z-10 space-y-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-blue-500/15 border border-blue-500/30">
              <Database className="w-6 h-6 text-blue-400" />
            </div>
            <div>
              <h1 className="text-xl font-semibold">Restauração de Dados</h1>
              <p className="text-sm text-gray-400">
                Importe um backup previamente exportado para reconstruir seus dados
              </p>
            </div>
          </div>

          <div className="flex items-start gap-2 rounded-lg bg-amber-500/10 border border-amber-500/20 px-4 py-3 text-sm text-amber-200">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <p>
              Esta página insere dados no banco a partir de um arquivo{' '}
              <code className="text-amber-100">moneyhub-backup.json</code>. Registros existentes
              com o mesmo ID serão ignorados. A restauração respeita a ordem de foreign keys.
            </p>
          </div>
        </div>
      </div>

      {/* File Upload */}
      <div className="rounded-xl bg-gray-900 border border-gray-800 p-6 space-y-5">
        <div className="flex items-center gap-2 text-sm text-gray-400">
          <Shield className="w-4 h-4 text-blue-500" />
          <span>
            Ordem de restauração: accounts → cards → categories → installments → transactions
          </span>
        </div>

        {!backupData ? (
          <label className="group flex flex-col items-center justify-center gap-3 p-8 rounded-xl border-2 border-dashed border-gray-700 hover:border-blue-500/50 bg-gray-800/30 hover:bg-blue-500/5 cursor-pointer transition-all duration-300">
            <div className="p-3 rounded-xl bg-gray-800 group-hover:bg-blue-500/15 transition-colors">
              <Upload className="w-8 h-8 text-gray-500 group-hover:text-blue-400 transition-colors" />
            </div>
            <div className="text-center">
              <p className="text-sm font-medium text-gray-300">
                Clique para selecionar ou arraste o arquivo
              </p>
              <p className="text-xs text-gray-500 mt-1">
                Aceita: <code className="text-gray-400">moneyhub-backup.json</code>
              </p>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleFileSelect}
              className="hidden"
            />
          </label>
        ) : (
          <div className="space-y-4">
            {/* File Info */}
            <div className="flex items-center gap-3 rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <FileUp className="w-5 h-5 text-blue-400 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-200 truncate">{fileName}</p>
                <p className="text-xs text-gray-500">
                  {formatBytes(fileSize)} • Exportado em{' '}
                  {new Date(backupData.exported_at).toLocaleString('pt-BR')}
                </p>
              </div>
              <button
                type="button"
                onClick={handleReset}
                disabled={restoring}
                className="p-2 rounded-lg hover:bg-gray-700 text-gray-400 hover:text-white disabled:opacity-50 transition-colors"
                title="Remover arquivo"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            </div>

            {/* Backup Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-3">
                <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Usuário</p>
                <p className="text-sm font-medium truncate">
                  {backupData.user?.email ?? backupData.user?.id ?? '—'}
                </p>
              </div>
              <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-3">
                <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">
                  Total de registros
                </p>
                <p className="text-sm font-medium">{totalRecords}</p>
              </div>
              <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-3">
                <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Tabelas</p>
                <p className="text-sm font-medium">
                  {RESTORE_ORDER.filter((t) => (backupData.tables[t]?.length ?? 0) > 0).length} /{' '}
                  {RESTORE_ORDER.length}
                </p>
              </div>
            </div>

            {/* Preview Table */}
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm text-gray-400">
                <Search className="w-4 h-4" />
                <span>Prévia dos dados</span>
              </div>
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
                    {RESTORE_ORDER.map((tableName) => {
                      const rows = backupData.tables[tableName];
                      const count = rows?.length ?? 0;
                      const p = progress[tableName];

                      return (
                        <tr key={tableName} className="border-t border-gray-800">
                          <td className="px-4 py-2.5 font-mono text-gray-300">{tableName}</td>
                          <td className="px-4 py-2.5 text-right">{count}</td>
                          <td className="px-4 py-2.5 text-right">
                            <span className="inline-flex items-center gap-1.5 text-xs">
                              {statusIcon(p.status)}
                              {p.status === 'pending' && (
                                <span className="text-gray-500">Aguardando</span>
                              )}
                              {p.status === 'running' && (
                                <span className="text-blue-400">
                                  {p.inserted}/{p.total}
                                </span>
                              )}
                              {p.status === 'success' && (
                                <span className="text-emerald-400">
                                  {p.inserted} OK
                                  {p.skipped > 0 && (
                                    <span className="text-amber-400 ml-1">
                                      ({p.skipped} ign.)
                                    </span>
                                  )}
                                </span>
                              )}
                              {p.status === 'skipped' && (
                                <span className="text-gray-500">Sem dados</span>
                              )}
                              {p.status === 'error' && (
                                <span className="text-red-400">Erro</span>
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                onClick={handleRestore}
                disabled={restoring || completed}
                className="flex items-center justify-center gap-2 flex-1 px-5 py-3 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed font-medium transition-colors"
              >
                {restoring ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    Restaurando...
                  </>
                ) : completed ? (
                  <>
                    <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                    Restauração Concluída
                  </>
                ) : (
                  <>
                    <Play className="w-5 h-5" />
                    Iniciar Restauração
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleReset}
                disabled={restoring}
                className="flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-gray-800 hover:bg-gray-700 border border-gray-700 disabled:opacity-50 disabled:cursor-not-allowed font-medium transition-colors"
              >
                <RotateCcw className="w-5 h-5" />
                Resetar
              </button>
            </div>
          </div>
        )}

        {parseError && (
          <div className="flex items-start gap-2 rounded-lg bg-red-500/10 border border-red-500/20 px-4 py-3 text-sm text-red-300">
            <XCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <p>{parseError}</p>
          </div>
        )}

        {globalError && (
          <div className="flex items-start gap-2 rounded-lg bg-red-500/10 border border-red-500/20 px-4 py-3 text-sm text-red-300">
            <XCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <p>{globalError}</p>
          </div>
        )}
      </div>

      {/* Completion Summary */}
      {completed && (
        <div className="rounded-xl bg-gray-900 border border-emerald-500/30 p-6 space-y-4">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-emerald-400" />
            <h2 className="font-semibold">Restauração Finalizada</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">
                Registros inseridos
              </p>
              <p className="text-sm font-medium text-emerald-400">{totalInserted}</p>
            </div>
            <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">
                Registros ignorados
              </p>
              <p className="text-sm font-medium text-amber-400">{totalSkipped}</p>
            </div>
            <div className="rounded-lg bg-gray-800/50 border border-gray-700/50 p-4">
              <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">
                Horário
              </p>
              <p className="text-sm font-medium">
                {new Date().toLocaleString('pt-BR')}
              </p>
            </div>
          </div>

          {/* Per-table error details */}
          {Object.entries(progress).some(([, p]) => p.error) && (
            <div className="space-y-2">
              <p className="text-sm text-gray-400">Detalhes dos erros</p>
              {Object.entries(progress)
                .filter(([, p]) => p.error)
                .map(([table, p]) => (
                  <div
                    key={table}
                    className="rounded-lg bg-red-500/5 border border-red-500/20 px-4 py-2.5 text-xs text-red-200 font-mono"
                  >
                    <span className="text-red-400">{table}:</span> {p.error}
                  </div>
                ))}
            </div>
          )}

          <p className="text-xs text-gray-500">
            Verifique o console do navegador para logs detalhados de cada tabela restaurada.
          </p>
        </div>
      )}
    </div>
  );
};

export default RestorePage;
