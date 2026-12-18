import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link as RouterLink, useBlocker, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Flex, TitleBar } from '@dynatrace/strato-components/layouts';
import { Button } from '@dynatrace/strato-components/buttons';
import { FormField, Label, Select } from '@dynatrace/strato-components/forms';
import { Chip, MessageContainer } from '@dynatrace/strato-components/content';
import { Modal } from '@dynatrace/strato-components/overlays';
import { showToast } from '@dynatrace/strato-components/notifications';
import { Link, Paragraph } from '@dynatrace/strato-components/typography';
import { toCsv } from '../../../shared/csv';
import type { Column, ColumnType, LookupMeta, SaveErrorCode, SaveRequest, SaveResult } from '../../../shared/types';
import { ColumnDialog, type ColumnDialogMode } from '../components/ColumnDialog';
import { DetailsDialog } from '../components/DetailsDialog';
import { DelayedProgress } from '../components/DelayedProgress';
import { EditableGrid } from '../components/EditableGrid';
import { MultilineDialog } from '../components/MultilineDialog';
import { commitText, dialogResult } from '../data/multiline';
import {
  cancelDraft,
  commitAll,
  commitDraft,
  inputDraft,
  invalidDraftCount,
  renameDraftColumn,
  type Drafts,
} from '../data/cellDrafts';
import { removedBackupsNote } from '../data/backups';
import { callFunction } from '../data/callFunction';
import { csvFileName, downloadText } from '../data/download';
import {
  addColumn,
  addRow,
  cellKey,
  changedCells,
  deleteColumn,
  deleteRows,
  hasChanges,
  modelFromTable,
  modelToTable,
  reloadProblem,
  renameColumn,
  replaceContents,
  setCell,
  type EditorModel,
} from '../data/editorModel';
import { importCsv, readCsvFile } from '../data/importCsv';
import {
  afterSave,
  buildSaveMeta,
  checkBeforeSave,
  descriptiveChanged,
  editorBusy,
  resolveDescriptive,
  resolveLookupField,
  saveErrorTitle,
  type Descriptive,
} from '../data/saveLogic';
import { useLookup } from '../data/useLookup';
import type { NewLookupDraft } from '../components/NewLookupDialog';
import type { EditorLocationState } from './Overview';
import { AccentButton } from '../components/AccentButton';

interface Session {
  /** The version last loaded or saved; dirty tracking compares against it. */
  baseline: EditorModel;
  model: EditorModel;
  meta: LookupMeta | null;
  lookupField: string | null;
  descriptive: Descriptive;
  /** Display name and description as last loaded or saved; dirty tracking compares against it. */
  savedDescriptive: Descriptive;
  /** versionHash of the baseline; null for a new lookup or an incomplete load. */
  versionHash: string | null;
  readOnlyReason?: string;
  isNew: boolean;
}

interface ActionError {
  code: SaveErrorCode;
  message: string;
  title?: string;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function sessionFromDraft(draft: NewLookupDraft): Session {
  const model = modelFromTable(draft.table);
  return {
    // An empty baseline makes every cell of the new lookup count as changed.
    baseline: modelFromTable({ columns: [], rows: [] }),
    model,
    meta: null,
    lookupField: draft.lookupField,
    descriptive: { displayName: draft.displayName || undefined, description: draft.description || undefined },
    savedDescriptive: {},
    versionHash: null,
    isNew: true,
  };
}

function KeyColumnDialog(props: { columns: Column[]; onCancel: () => void; onConfirm: (field: string) => void }) {
  const [field, setField] = useState<string | null>(props.columns[0]?.name ?? null);
  return (
    <Modal
      show
      title="Confirm the key column"
      size="small"
      onDismiss={props.onCancel}
      footer={
        <Flex justifyContent="flex-end" gap={8}>
          <Button onClick={props.onCancel}>Cancel</Button>
          <AccentButton disabled={!field} onClick={() => field && props.onConfirm(field)}>
            Save with this key
          </AccentButton>
        </Flex>
      }
    >
      <Flex flexDirection="column" gap={16}>
        <Paragraph>
          The key column of this lookup is not known. Values in the key column must be unique and not empty.
        </Paragraph>
        <FormField>
          <Label>Key column</Label>
          <Select value={field} onChange={(v) => setField(v)}>
            <Select.Content>
              {props.columns.map((c) => (
                <Select.Option key={c.name} value={c.name}>
                  {c.name}
                </Select.Option>
              ))}
            </Select.Content>
          </Select>
        </FormField>
      </Flex>
    </Modal>
  );
}

/** Route element for /edit/*: one Editor instance per path. */
export const EditorRoute = () => {
  const params = useParams();
  const location = useLocation();
  const path = '/' + (params['*'] ?? '');
  const state = location.state as EditorLocationState | null;
  return <Editor key={path} path={path} initialNew={state?.newLookup ?? null} />;
};

export function Editor({ path, initialNew }: { path: string; initialNew: NewLookupDraft | null }) {
  const navigate = useNavigate();
  const { load, reload } = useLookup(path, initialNew === null);
  const [session, setSession] = useState<Session | null>(() => (initialNew ? sessionFromDraft(initialNew) : null));
  const [drafts, setDrafts] = useState<Drafts>(() => new Map());
  const [selectedRows, setSelectedRows] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<ActionError | null>(null);
  // A failed CSV import has its own banner: it must not replace a save conflict (with its Reload/Export actions).
  const [importError, setImportError] = useState<string | null>(null);
  const [columnDialog, setColumnDialog] = useState<ColumnDialogMode | null>(null);
  const [askKey, setAskKey] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editDetails, setEditDetails] = useState(false);
  const allowLeave = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Take over a (re)loaded version.
  useEffect(() => {
    if (load.state !== 'done' || load.result.status !== 'ok') return;
    const r = load.result;
    const model = modelFromTable(r.table);
    const descriptive = resolveDescriptive(r.meta, r.file);
    setSession({
      baseline: model,
      model,
      meta: r.meta,
      lookupField: resolveLookupField(r.meta, r.file),
      descriptive,
      savedDescriptive: descriptive,
      versionHash: r.versionHash,
      readOnlyReason: r.readOnlyReason,
      isNew: false,
    });
    setDrafts(new Map());
    setSelectedRows({});
    setActionError(null);
    setImportError(null);
  }, [load]);

  const doReload = useCallback(() => {
    allowLeave.current = false;
    // The result of the reload is shown instead (reloadProblem), so the conflict banner that led here goes away.
    setActionError(null);
    if (initialNew) navigate(`/edit${path}`, { replace: true, state: null });
    void reload();
  }, [initialNew, navigate, path, reload]);

  const readOnly = !session || !!session.readOnlyReason || (!session.isNew && session.versionHash === null);
  // A (re)load replaces the session when it finishes (also right after the first save of a new lookup,
  // when the route state is cleared); edits typed meanwhile would be lost, so lock the editor until then.
  const busy = editorBusy({ saving, loading: initialNew === null && load.state === 'loading' });
  const locked = readOnly || busy;
  const changed = useMemo(() => (session ? changedCells(session.baseline, session.model) : new Set<string>()), [session]);
  const dirty =
    !!session &&
    (session.isNew ||
      drafts.size > 0 ||
      hasChanges(session.baseline, session.model) ||
      descriptiveChanged(session.savedDescriptive, session.descriptive));

  // Unsaved-changes guard: route changes and browser unload.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && !allowLeave.current && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Older browsers only show the prompt when returnValue is set.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const updateModel = useCallback((f: (m: EditorModel) => EditorModel) => {
    setSession((s) => (s ? { ...s, model: f(s.model) } : s));
  }, []);

  const dropDrafts = useCallback((match: (key: string) => boolean) => {
    setDrafts((d) => {
      if (![...d.keys()].some(match)) return d;
      return new Map([...d].filter(([k]) => !match(k)));
    });
  }, []);

  // Keystrokes only update the draft (raw text); the model changes on commit (blur, Enter, Save).
  const onInput = useCallback((rowId: string, column: Column, text: string) => {
    setDrafts((d) => inputDraft(d, rowId, column, text));
  }, []);

  // Latest state for event handlers that must update model and drafts together.
  const latest = useRef({ session, drafts });
  latest.current = { session, drafts };

  const onCommit = useCallback((rowId: string, column: string) => {
    const { session: s, drafts: d } = latest.current;
    if (!s || !d.has(cellKey(rowId, column))) return;
    const r = commitDraft(s.model, d, rowId, column);
    if (r.model !== s.model) updateModel(() => r.model);
    if (r.drafts !== d) setDrafts(r.drafts);
  }, [updateModel]);

  const [textEdit, setTextEdit] = useState<{ rowId: string; column: string } | null>(null);
  const onEditText = useCallback((rowId: string, column: string) => setTextEdit({ rowId, column }), []);

  const applyText = (rowId: string, column: string, text: string) => {
    const { session: s, drafts: d } = latest.current;
    if (!s) return;
    const original = s.model.rows.find((r) => r.id === rowId)?.values[column];
    const r = commitText(s.model, d, rowId, column, dialogResult(original, text));
    if (r.model !== s.model) updateModel(() => r.model);
    if (r.drafts !== d) setDrafts(r.drafts);
  };

  const onCancel = useCallback((rowId: string, column: string) => {
    setDrafts((d) => cancelDraft(d, rowId, column));
  }, []);

  const onSetNull = useCallback(
    (rowId: string, column: string) => {
      updateModel((m) => setCell(m, rowId, column, null));
      dropDrafts((k) => k === cellKey(rowId, column));
    },
    [updateModel, dropDrafts],
  );

  const onDeleteRows = useCallback(
    (ids: string[]) => {
      updateModel((m) => deleteRows(m, ids));
      dropDrafts((k) => ids.some((id) => k.startsWith(`${id}\u0000`)));
      setSelectedRows({});
    },
    [updateModel, dropDrafts],
  );
  const onDeleteRow = useCallback((rowId: string) => onDeleteRows([rowId]), [onDeleteRows]);

  const onAddRow = () => updateModel((m) => addRow(m).model);

  const columnOps = {
    onAdd: (name: string, type: ColumnType) => {
      if (!session) return;
      const next = addColumn(session.model, name, type);
      updateModel(() => next);
    },
    onRename: (from: string, to: string) => {
      if (!session) return;
      const next = renameColumn(session.model, from, to);
      setSession({ ...session, model: next, lookupField: session.lookupField === from ? to : session.lookupField });
      setDrafts((d) => renameDraftColumn(d, from, to));
    },
    onDelete: (name: string) => {
      if (!session) return;
      const next = deleteColumn(session.model, name);
      updateModel(() => next);
      dropDrafts((k) => k.endsWith(`\u0000${name}`));
    },
  };

  const onImport = async (file: File | undefined) => {
    if (!file || !session) return;
    setImportError(null);
    try {
      const table = importCsv(await readCsvFile(file), session.model.columns);
      const lookupField = session.lookupField && table.columns.some((c) => c.name === session.lookupField) ? session.lookupField : null;
      setSession({ ...session, model: replaceContents(session.model, table), lookupField });
      setDrafts(new Map());
      setSelectedRows({});
      showToast({ type: 'success', title: 'CSV imported', message: `${table.rows.length} rows replace the current contents. Save to keep them.` });
    } catch (e) {
      setImportError(errorText(e));
    }
  };

  const onExport = () => {
    if (!session) return;
    // Include valid edits that are not committed yet; invalid drafts are left out.
    downloadText(csvFileName(path), toCsv(modelToTable(commitAll(session.model, drafts).model)));
  };

  const save = async (lookupField: string) => {
    if (!session || saving) return;
    setActionError(null);
    // Commit every pending valid draft first; invalid ones stay visible and block the save.
    const committed = commitAll(session.model, drafts);
    if (committed.model !== session.model) updateModel(() => committed.model);
    setDrafts(committed.drafts);
    const invalid = invalidDraftCount(committed.drafts);
    if (invalid > 0) {
      setActionError({ code: 'INVALID', message: `Fix ${invalid} invalid cell(s) before saving.` });
      return;
    }
    const table = modelToTable(committed.model);
    const savedDescriptive = session.descriptive;
    const meta = buildSaveMeta(lookupField, savedDescriptive);
    const request: SaveRequest = { path, table, meta, expectedHash: session.isNew ? null : session.versionHash };
    const problem = checkBeforeSave(request);
    if (problem) {
      setActionError({ code: 'INVALID', message: problem });
      return;
    }
    const savedModel = committed.model;
    setSaving(true);
    let result: SaveResult;
    try {
      result = await callFunction<SaveRequest, SaveResult>('save-lookup', request);
    } catch (e) {
      result = { ok: false, code: 'FAILED', message: errorText(e) };
    } finally {
      setSaving(false);
    }
    const next = afterSave(result);
    if (next.kind === 'error') {
      setActionError({ code: next.code, message: next.message });
      return;
    }
    for (const w of next.warnings) showToast({ type: 'warning', title: 'Saved with a warning', message: w, lifespan: 'infinite' });
    if (next.kind === 'reload') {
      doReload();
      return;
    }
    showToast({ type: 'success', title: 'Lookup saved', message: removedBackupsNote(result) });
    setSession((s) =>
      s
        ? {
            ...s,
            baseline: savedModel,
            savedDescriptive,
            versionHash: next.versionHash,
            lookupField,
            meta: { ...meta, columns: table.columns },
            isNew: false,
          }
        : s,
    );
    if (session.isNew) navigate(`/edit${path}`, { replace: true, state: null });
  };

  const onSave = () => {
    if (!session) return;
    if (!session.lookupField) setAskKey(true);
    else void save(session.lookupField);
  };

  const onDelete = async () => {
    if (!session?.versionHash) return;
    setConfirmDelete(false);
    setSaving(true);
    let result: SaveResult;
    try {
      result = await callFunction<{ path: string; expectedHash: string }, SaveResult>('delete-lookup', {
        path,
        expectedHash: session.versionHash,
      });
    } catch (e) {
      result = { ok: false, code: 'FAILED', message: errorText(e) };
    } finally {
      setSaving(false);
    }
    if (!result.ok) {
      setActionError({ code: result.code, message: result.message, title: 'Delete failed' });
      return;
    }
    showToast({ type: 'success', title: 'Lookup deleted', message: `${path} can be restored from Deleted lookups.` });
    allowLeave.current = true;
    navigate('/');
  };

  // ---------- render ----------

  if (!session) {
    if (load.state === 'error') {
      return (
        <Flex flexDirection="column" padding={16} gap={16}>
          <MessageContainer variant="critical">
            <MessageContainer.Title>The lookup could not be loaded</MessageContainer.Title>
            <MessageContainer.Description>{load.message}</MessageContainer.Description>
            <MessageContainer.Actions>
              <Button onClick={() => void reload()}>Retry</Button>
            </MessageContainer.Actions>
          </MessageContainer>
        </Flex>
      );
    }
    if (load.state === 'done') {
      const missing = load.result.status === 'missing';
      return (
        <Flex flexDirection="column" padding={16} gap={16}>
          <MessageContainer variant="warning">
            <MessageContainer.Title>{missing ? 'Lookup not found' : 'This path cannot be edited'}</MessageContainer.Title>
            <MessageContainer.Description>
              {missing ? `No lookup exists at ${path}.` : `${path} is not an editable lookup path.`}
            </MessageContainer.Description>
          </MessageContainer>
          <Link as={RouterLink} to="/">
            Back to lookups
          </Link>
        </Flex>
      );
    }
    return (
      <Flex padding={32} justifyContent="center">
        <DelayedProgress label="Loading lookup" />
      </Flex>
    );
  }

  const { model } = session;
  const problem = reloadProblem(load, path);
  const title = session.descriptive.displayName || path;

  return (
    <Flex flexDirection="column" padding={16} gap={16}>
      <TitleBar>
        <TitleBar.Navigation>
          <Link as={RouterLink} to="/">
            Lookups
          </Link>
        </TitleBar.Navigation>
        <TitleBar.Title>
          {title}
        </TitleBar.Title>
        {dirty && (
          <TitleBar.Suffix>
            <Chip color="warning" variant="accent">
              Unsaved changes
            </Chip>
          </TitleBar.Suffix>
        )}
        <TitleBar.Subtitle>
          {path} · {model.rows.length} rows · key column: {session.lookupField ?? 'not set'}
          {session.descriptive.description ? ` · ${session.descriptive.description}` : ''}
        </TitleBar.Subtitle>
        <TitleBar.Action style={{ flexShrink: 0 }}>
          <Flex gap={8}>
            {!session.isNew && <Button onClick={() => navigate(`/versions${path}`)}>Versions</Button>}
            {!session.isNew && (
              <Button color="critical" disabled={busy || session.versionHash === null} onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
            )}
            <AccentButton loading={saving} disabled={locked || !dirty} onClick={onSave}>
              Save
            </AccentButton>
          </Flex>
        </TitleBar.Action>
      </TitleBar>

      <Flex gap={8} flexWrap="wrap">
        <Button disabled={locked} onClick={() => setEditDetails(true)}>
          Edit details
        </Button>
        <Button disabled={locked} onClick={onAddRow}>
          Add row
        </Button>
        <Button disabled={locked} onClick={() => setColumnDialog('add')}>
          Add column
        </Button>
        <Button disabled={locked} onClick={() => setColumnDialog('rename')}>
          Rename column
        </Button>
        <Button disabled={locked || model.columns.length < 2} onClick={() => setColumnDialog('delete')}>
          Delete column
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept=".csv,text/csv"
          style={{ display: 'none' }}
          onChange={(e) => {
            void onImport(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <Button disabled={locked} onClick={() => fileInput.current?.click()}>
          Import CSV
        </Button>
      </Flex>

      {session.readOnlyReason && (
        <MessageContainer variant="warning">
          <MessageContainer.Title>Read-only</MessageContainer.Title>
          <MessageContainer.Description>{session.readOnlyReason}</MessageContainer.Description>
          <MessageContainer.Actions>
            <Button onClick={doReload}>Reload</Button>
          </MessageContainer.Actions>
        </MessageContainer>
      )}

      {problem && (
        <MessageContainer variant={problem.variant}>
          <MessageContainer.Title>{problem.title}</MessageContainer.Title>
          <MessageContainer.Description>{problem.message}</MessageContainer.Description>
          <MessageContainer.Actions>
            <Button onClick={() => void reload()}>Try again</Button>
            <Button onClick={onExport}>Export my version as CSV</Button>
          </MessageContainer.Actions>
        </MessageContainer>
      )}

      {importError && (
        <MessageContainer variant="critical" onDismiss={() => setImportError(null)}>
          <MessageContainer.Title>CSV import failed</MessageContainer.Title>
          <MessageContainer.Description>{importError}</MessageContainer.Description>
        </MessageContainer>
      )}

      {actionError && (
        <MessageContainer variant="critical" onDismiss={() => setActionError(null)}>
          <MessageContainer.Title>{actionError.title ?? saveErrorTitle(actionError.code)}</MessageContainer.Title>
          <MessageContainer.Description>{actionError.message}</MessageContainer.Description>
          {actionError.code === 'CONFLICT' && (
            <MessageContainer.Actions>
              <Button onClick={doReload}>Reload (discard my changes)</Button>
              <Button onClick={onExport}>Export my version as CSV</Button>
            </MessageContainer.Actions>
          )}
          {actionError.code === 'EXISTS' && (
            <MessageContainer.Actions>
              <Button onClick={onExport}>Export my version as CSV</Button>
              <Button onClick={doReload}>Open the existing lookup (discard my changes)</Button>
            </MessageContainer.Actions>
          )}
        </MessageContainer>
      )}

      <EditableGrid
        columns={model.columns}
        rows={model.rows}
        lookupField={session.lookupField}
        readOnly={locked}
        changed={changed}
        drafts={drafts}
        selectedRows={selectedRows}
        onSelectedRowsChange={setSelectedRows}
        onInput={onInput}
        onCommit={onCommit}
        onCancel={onCancel}
        onEditText={onEditText}
        onSetNull={onSetNull}
        onDeleteRow={onDeleteRow}
        onDeleteRows={onDeleteRows}
        onExport={onExport}
        exportDisabled={busy}
      />

      {columnDialog && (
        <ColumnDialog
          mode={columnDialog}
          columns={model.columns}
          lookupField={session.lookupField}
          onDismiss={() => setColumnDialog(null)}
          {...columnOps}
        />
      )}

      {textEdit && (
        <MultilineDialog
          column={textEdit.column}
          initialText={(() => {
            const v = model.rows.find((r) => r.id === textEdit.rowId)?.values[textEdit.column];
            return v === null || v === undefined ? '' : String(v);
          })()}
          readOnly={locked}
          onCancel={() => setTextEdit(null)}
          onSave={(text) => {
            applyText(textEdit.rowId, textEdit.column, text);
            setTextEdit(null);
          }}
        />
      )}

      {askKey && (
        <KeyColumnDialog
          columns={model.columns}
          onCancel={() => setAskKey(false)}
          onConfirm={(field) => {
            setAskKey(false);
            // The key is stored by save() once it succeeded; a failed save lets the user choose another key.
            void save(field);
          }}
        />
      )}

      {confirmDelete && (
        <Modal
          show
          title="Delete lookup?"
          size="small"
          onDismiss={() => setConfirmDelete(false)}
          footer={
            <Flex justifyContent="flex-end" gap={8}>
              <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
              <Button variant="accent" color="critical" onClick={() => void onDelete()}>
                Delete
              </Button>
            </Flex>
          }
        >
          <Paragraph>
            {path} is deleted. A backup of the current version is kept, so it can be restored from Deleted lookups for 30
            days.{dirty ? ' Your unsaved changes are lost.' : ''}
          </Paragraph>
        </Modal>
      )}

      {editDetails && (
        <DetailsDialog
          initial={session.descriptive}
          onCancel={() => setEditDetails(false)}
          onApply={(descriptive) => {
            setEditDetails(false);
            setSession((s) => (s ? { ...s, descriptive } : s));
          }}
        />
      )}

      {blocker.state === 'blocked' && (
        <Modal
          show
          title="Discard unsaved changes?"
          size="small"
          onDismiss={() => blocker.reset()}
          footer={
            <Flex justifyContent="flex-end" gap={8}>
              <Button onClick={() => blocker.reset()}>Stay</Button>
              <Button variant="accent" color="critical" onClick={() => blocker.proceed()}>
                Discard and leave
              </Button>
            </Flex>
          }
        >
          <Paragraph>You have unsaved changes in {path}. They are lost if you leave this page.</Paragraph>
        </Modal>
      )}
    </Flex>
  );
}
