import React, { useMemo, useRef, useState } from "react";
import { Modal } from "@dynatrace/strato-components/overlays";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Button } from "@dynatrace/strato-components/buttons";
import {
  FormField,
  FormFieldMessages,
  Label,
  Radio,
  RadioGroup,
  Select,
  TextInput,
} from "@dynatrace/strato-components/forms";
import { MessageContainer } from "@dynatrace/strato-components/content";
import { Code, Paragraph } from "@dynatrace/strato-components/typography";
import type { Column, LookupTable } from "../../../shared/types";
import { importCsv, readCsvFile } from "../data/importCsv";
import { MAX_DESCRIPTION, MAX_DISPLAY_NAME } from "../../../shared/validate";
import { parseColumnSpec, validateNewLookup, type NewLookupField } from "../data/newLookup";
import { AccentButton } from "./AccentButton";

export interface NewLookupDraft {
  path: string;
  table: LookupTable;
  lookupField: string;
  displayName: string;
  description: string;
}

interface NewLookupDialogProps {
  onDismiss: () => void;
  onCreate: (draft: NewLookupDraft) => void;
}

type Source = "columns" | "csv";
type Field = NewLookupField | "csv";

interface FieldMessage {
  field: Field;
  message: string;
}

function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <FormFieldMessages>
      <FormFieldMessages.Item variant="error" showImmediately message={message} />
    </FormFieldMessages>
  );
}

export function NewLookupDialog({ onDismiss, onCreate }: NewLookupDialogProps) {
  const [path, setPath] = useState("/lookups/");
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [source, setSource] = useState<Source>("columns");
  const [columnSpec, setColumnSpec] = useState("");
  const [csv, setCsv] = useState<{
    fileName: string;
    table: LookupTable;
  } | null>(null);
  const [lookupField, setLookupField] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldMessage[]>([]);
  const [csvError, setCsvError] = useState<string | null>(null);
  const errorFor = (field: Field) =>
    errors
      .filter((e) => e.field === field)
      .map((e) => e.message)
      .join(". ") || undefined;
  const fileInput = useRef<HTMLInputElement>(null);

  const parsed = useMemo<{ columns: Column[]; error: string | null }>(() => {
    if (source === "csv")
      return { columns: csv?.table.columns ?? [], error: null };
    try {
      return { columns: parseColumnSpec(columnSpec), error: null };
    } catch (e) {
      return { columns: [], error: e instanceof Error ? e.message : String(e) };
    }
  }, [source, columnSpec, csv]);

  const key =
    lookupField && parsed.columns.some((c) => c.name === lookupField)
      ? lookupField
      : (parsed.columns[0]?.name ?? null);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      setCsv({ fileName: file.name, table: importCsv(await readCsvFile(file), []) });
      setErrors([]);
      setCsvError(null);
    } catch (e) {
      setCsv(null);
      setCsvError(e instanceof Error ? e.message : String(e));
    }
  };

  const create = () => {
    const trimmedPath = path.trim();
    const errs: FieldMessage[] = parsed.error
      ? [{ field: "columns", message: parsed.error }]
      : validateNewLookup({
          path: trimmedPath,
          columns: parsed.columns,
          lookupField: key ?? "",
        });
    if (source === "csv" && !csv) {
      // No file yet: "Add at least one column" would only confuse, the file is what is missing.
      const rest = errs.filter((e) => e.field !== "columns");
      errs.length = 0;
      errs.push(...rest, { field: "csv", message: "Choose a CSV file" });
    }
    // In CSV mode the columns input is not visible, so its errors belong to the CSV file.
    setErrors(source === "csv" ? errs.map((e) => (e.field === "columns" ? { ...e, field: "csv" } : e)) : errs);
    if (errs.length > 0 || !key) return;
    let table: LookupTable;
    if (source === "csv" && csv) {
      table = csv.table;
    } else {
      const row: Record<string, null> = {};
      for (const c of parsed.columns) row[c.name] = null;
      table = { columns: parsed.columns, rows: [row] };
    }
    onCreate({
      path: trimmedPath,
      table,
      lookupField: key,
      displayName: displayName.trim(),
      description: description.trim(),
    });
  };

  return (
    <Modal
      show
      title="New lookup"
      size="medium"
      onDismiss={onDismiss}
      footer={
        <Flex justifyContent="flex-end" gap={8}>
          <Button onClick={onDismiss}>Cancel</Button>
          <AccentButton onClick={create}>
            Create
          </AccentButton>
        </Flex>
      }
    >
      <Flex flexDirection="column" gap={16}>
        <Paragraph>
          The lookup opens in the editor; it is created when you save it.
        </Paragraph>
        <FormField required>
          <Label>Path</Label>
          <TextInput
            value={path}
            onChange={(v) => setPath(v)}
            placeholder="/lookups/team/name"
          />
          <FieldError message={errorFor("path")} />
        </FormField>
        <FormField>
          <Label>Display name</Label>
          <TextInput value={displayName} maxLength={MAX_DISPLAY_NAME} onChange={(v) => setDisplayName(v)} />
        </FormField>
        <FormField>
          <Label>Description</Label>
          <TextInput value={description} maxLength={MAX_DESCRIPTION} onChange={(v) => setDescription(v)} />
        </FormField>
        <RadioGroup value={source} onChange={(v) => setSource(v as Source)}>
          <Radio value="columns">Start with empty columns</Radio>
          <Radio value="csv">Start from a CSV file</Radio>
        </RadioGroup>
        {source === "columns" ? (
          <FormField required>
            <Label>Columns</Label>
            <Paragraph>
              Column names separated by commas. Text columns need no type; add{" "}
              <Code>:long</Code>, <Code>:double</Code>, <Code>:boolean</Code> or{" "}
              <Code>:timestamp</Code> for other types. Example:{" "}
              <Code>ip, port:long, active:boolean</Code>
            </Paragraph>
            <TextInput
              value={columnSpec}
              onChange={(v) => setColumnSpec(v)}
              placeholder="ip, port:long, active:boolean"
            />
            <FieldError message={errorFor("columns")} />
          </FormField>
        ) : (
          <Flex alignItems="center" gap={8}>
            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              style={{ display: "none" }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                // Reset so that choosing the same (corrected) file again triggers onChange.
                e.target.value = "";
                void onFile(file);
              }}
            />
            <Button onClick={() => fileInput.current?.click()}>
              Choose CSV file
            </Button>
            <Paragraph>
              {csv
                ? `${csv.fileName}: ${csv.table.rows.length} rows, ${csv.table.columns.length} columns`
                : "No file chosen"}
            </Paragraph>
          </Flex>
        )}
        {source === "csv" && (csvError ?? errorFor("csv")) && (
          <MessageContainer variant="critical">
            <MessageContainer.Description>{csvError ?? errorFor("csv")}</MessageContainer.Description>
          </MessageContainer>
        )}
        <FormField required>
          <Label>Key column</Label>
          <Select
            value={key}
            onChange={(v) => setLookupField(v)}
            disabled={parsed.columns.length === 0}
          >
            <Select.Content>
              {parsed.columns.map((c) => (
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
