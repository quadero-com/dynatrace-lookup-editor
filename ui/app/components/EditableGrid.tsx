import React, {
  createContext,
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import {
  DataTable,
  DataTableDefaultCell,
  TableActionsMenu,
  type DataTableColumnDef,
} from "@dynatrace/strato-components/tables";
import {
  FormField,
  FormFieldMessages,
  TextInput,
} from "@dynatrace/strato-components/forms";
import { Button } from "@dynatrace/strato-components/buttons";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Text } from "@dynatrace/strato-components/typography";
import Colors from "@dynatrace/strato-design-tokens/colors";
import Spacings from "@dynatrace/strato-design-tokens/spacings";
import type { Cell, Column } from "../../../shared/types";
import type { CellDraft } from "../data/cellDrafts";
import { cellAriaLabel, cellKey, type EditorRow } from "../data/editorModel";
import { isInlineEditable, multilinePreview } from "../data/multiline";
import { MultilineDialog } from "./MultilineDialog";

interface GridContextValue {
  readOnly: boolean;
  /** 1-based position of each row (by id), as used in messages like "duplicate at rows 3, 7". */
  rowNumbers: Map<string, number>;
  changed: Set<string>;
  drafts: Map<string, CellDraft>;
  onInput: (rowId: string, column: Column, text: string) => void;
  onCommit: (rowId: string, column: string) => void;
  onCancel: (rowId: string, column: string) => void;
  onSetNull: (rowId: string, column: string) => void;
  onEditText: (rowId: string, column: string) => void;
}

const GridContext = createContext<GridContextValue | null>(null);

/**
 * Strato positions the cell-actions trigger only inside its own default cells; next to our custom
 * input cells it falls back to the left edge and covers the value. Pin it to the right, centred.
 */
const GRID_CLASS = "lookup-editor-grid";
const GRID_STYLE = `.${GRID_CLASS} button[aria-label^="Show actions for cell"] {
  left: auto !important;
  right: 6px !important;
  top: 50% !important;
  transform: translateY(-50%);
}`;

function displayText(value: Cell | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/** Column id of the row-number column; '#' cannot occur in a valid column name. */
const ROW_NUMBER_ID = "#row";

function RowNumber({ rowId }: { rowId: string }) {
  const ctx = useContext(GridContext);
  return (
    <DataTableDefaultCell>
      {ctx?.rowNumbers.get(rowId) ?? ""}
    </DataTableDefaultCell>
  );
}

interface EditableCellProps {
  rowId: string;
  column: Column;
  value: Cell | undefined;
}

const EditableCell = memo(function EditableCell({
  rowId,
  column,
  value,
}: EditableCellProps) {
  const ctx = useContext(GridContext);
  if (!ctx) return null;
  const key = cellKey(rowId, column.name);
  if (!isInlineEditable(column.type, value)) {
    // A single-line input would drop the line breaks: show read-only, edit in the multi-line dialog.
    return (
      <Flex
        alignItems="center"
        gap={4}
        style={{
          width: "100%",
          minHeight: Spacings.Size32,
          paddingInline: Spacings.Size8,
          boxSizing: "border-box",
          background: ctx.changed.has(key)
            ? Colors.Background.Container.Warning.Default
            : undefined,
        }}
      >
        <Text
          style={{
            flex: 1,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
          title={String(value)}
        >
          {multilinePreview(String(value))}
        </Text>
        <Button
          size="condensed"
          onClick={() => ctx.onEditText(rowId, column.name)}
        >
          {ctx.readOnly ? "View" : "Edit"}
        </Button>
      </Flex>
    );
  }
  const draft = ctx.drafts.get(key);
  const isNull = !draft && (value === null || value === undefined);
  // A cell being edited counts as changed until it is committed or cancelled.
  const changed = ctx.changed.has(key) || draft !== undefined;
  return (
    <div
      style={{
        width: "100%",
        background: changed
          ? Colors.Background.Container.Warning.Default
          : undefined,
      }}
      title={changed ? "Changed" : undefined}
    >
      <FormField>
        <TextInput
          aria-label={cellAriaLabel(column.name, ctx.rowNumbers.get(rowId), changed)}
          value={draft ? draft.text : displayText(value)}
          placeholder={isNull ? "null" : undefined}
          readOnly={ctx.readOnly}
          onChange={(text) => ctx.onInput(rowId, column, text)}
          onBlur={() => ctx.onCommit(rowId, column.name)}
          onKeyDown={(e) => {
            if (e.key === "Enter") ctx.onCommit(rowId, column.name);
            else if (e.key === "Escape") ctx.onCancel(rowId, column.name);
          }}
        />
        {draft?.error && (
          <FormFieldMessages>
            <FormFieldMessages.Item
              variant="error"
              showImmediately
              message={draft.error}
            />
          </FormFieldMessages>
        )}
      </FormField>
    </div>
  );
});

interface EditableGridProps {
  columns: Column[];
  rows: EditorRow[];
  lookupField: string | null;
  readOnly: boolean;
  changed: Set<string>;
  drafts: Map<string, CellDraft>;
  selectedRows: Record<string, boolean>;
  onSelectedRowsChange: (selected: Record<string, boolean>) => void;
  onInput: (rowId: string, column: Column, text: string) => void;
  onCommit: (rowId: string, column: string) => void;
  onCancel: (rowId: string, column: string) => void;
  onSetNull: (rowId: string, column: string) => void;
  /** Opens the multi-line editor. Without it, multi-line values can only be viewed (read-only dialog). */
  onEditText?: (rowId: string, column: string) => void;
  onDeleteRow: (rowId: string) => void;
  /** Deletes the selected rows; shown above the table while rows are selected. */
  onDeleteRows?: (rowIds: string[]) => void;
  /** Exports the current contents; shown as a table action. */
  onExport?: () => void;
  /** Disables Export CSV, e.g. while saving. */
  exportDisabled?: boolean;
}

/**
 * DataTable with a TextInput in every cell. While a cell is edited the input shows the raw text
 * (a draft); it is committed on blur or Enter, Escape cancels. Invalid drafts show an error,
 * changed cells get a warning background, null is shown as a grey "null" placeholder.
 */
export function EditableGrid(props: EditableGridProps) {
  const {
    columns,
    rows,
    lookupField,
    readOnly,
    changed,
    drafts,
    onInput,
    onCommit,
    onCancel,
    onSetNull,
    onDeleteRow,
  } = props;
  const [viewing, setViewing] = useState<{
    rowId: string;
    column: string;
  } | null>(null);
  const view = useCallback(
    (rowId: string, column: string) => setViewing({ rowId, column }),
    [],
  );
  const onEditText = props.onEditText ?? view;

  const rowNumbers = useMemo(
    () => new Map(rows.map((r, i) => [r.id, i + 1])),
    [rows],
  );
  const ctx = useMemo<GridContextValue>(
    () => ({
      readOnly,
      rowNumbers,
      changed,
      drafts,
      onInput,
      onCommit,
      onCancel,
      onSetNull,
      onEditText,
    }),
    [
      readOnly,
      rowNumbers,
      changed,
      drafts,
      onInput,
      onCommit,
      onCancel,
      onSetNull,
      onEditText,
    ],
  );

  const stringColumns = useMemo(
    () =>
      new Set(columns.filter((c) => c.type === "string").map((c) => c.name)),
    [columns],
  );

  const tableColumns = useMemo<DataTableColumnDef<EditorRow>[]>(
    () => [
      {
        id: ROW_NUMBER_ID,
        header: "Row",
        accessor: (row: EditorRow) => row.id,
        width: 72,
        alignment: "right",
        cell: ({ rowData }) => <RowNumber rowId={rowData.id} />,
      },
      ...columns.map((c): DataTableColumnDef<EditorRow> => ({
        id: c.name,
        header: `${c.name} (${c.type}${c.name === lookupField ? ", key" : ""})`,
        accessor: (row: EditorRow) => row.values[c.name],
        minWidth: 160,
        cell: ({ rowData }) => (
          <EditableCell
            rowId={rowData.id}
            column={c}
            value={rowData.values[c.name]}
          />
        ),
      })),
    ],
    [columns, lookupField],
  );

  return (
    <GridContext.Provider value={ctx}>
      <style>{GRID_STYLE}</style>
      <div className={GRID_CLASS}>
        <DataTable
          data={rows}
          columns={tableColumns}
          rowId={(row) => row.id}
          resizable
          fullWidth
          variant={{ rowDensity: "default", verticalAlignment: "center" }}
          selectableRows={!readOnly}
          selectedRows={props.selectedRows}
          onRowSelectionChange={props.onSelectedRowsChange}
        >
          <DataTable.Pagination defaultPageSize={50} />
          {props.onExport && (
            <DataTable.TableActions>
              <Button disabled={props.exportDisabled} onClick={props.onExport}>
                Export CSV
              </Button>
            </DataTable.TableActions>
          )}
          {!readOnly && props.onDeleteRows && (
            <DataTable.SelectedRowsActions>
              {(selected) => (
                <Button onClick={() => props.onDeleteRows?.(selected.map((r) => r.rowId))}>
                  Delete selected rows ({selected.length})
                </Button>
              )}
            </DataTable.SelectedRowsActions>
          )}
          {!readOnly && (
            <DataTable.CellActions
              column={(id: string) => id !== ROW_NUMBER_ID}
            >
              {({ rowId, columnDef }) => (
                <TableActionsMenu>
                  <TableActionsMenu.Item
                    onSelect={() => onSetNull(rowId, columnDef.id)}
                  >
                    Set to null
                  </TableActionsMenu.Item>
                </TableActionsMenu>
              )}
            </DataTable.CellActions>
          )}
          {!readOnly && props.onEditText && (
            <DataTable.CellActions
              column={(id: string) => stringColumns.has(id)}
            >
              {({ rowId, columnDef }) => (
                <TableActionsMenu>
                  <TableActionsMenu.Item
                    onSelect={() => onEditText(rowId, columnDef.id)}
                  >
                    Edit as multi-line text
                  </TableActionsMenu.Item>
                </TableActionsMenu>
              )}
            </DataTable.CellActions>
          )}
          {!readOnly && (
            <DataTable.RowActions>
              {(_row: EditorRow, { rowId }) => (
                <Button
                  size="condensed"
                  onClick={() => onDeleteRow(rowId)}
                  aria-label="Delete row"
                >
                  Delete
                </Button>
              )}
            </DataTable.RowActions>
          )}
        </DataTable>
      </div>
      {viewing && (
        <MultilineDialog
          column={viewing.column}
          initialText={String(
            rows.find((r) => r.id === viewing.rowId)?.values[viewing.column] ??
              "",
          )}
          readOnly
          onCancel={() => setViewing(null)}
          onSave={() => setViewing(null)}
        />
      )}
    </GridContext.Provider>
  );
}
