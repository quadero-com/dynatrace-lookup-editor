import React, { useMemo, useState } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import { Link } from '@dynatrace/strato-components/typography';
import { Flex } from '@dynatrace/strato-components/layouts';
import { TitleBar } from '@dynatrace/strato-components/layouts';
import { Button } from '@dynatrace/strato-components/buttons';
import { SearchInput } from '@dynatrace/strato-components/forms';
import { EmptyState, MessageContainer } from '@dynatrace/strato-components/content';
import { DataTable, DataTableDefaultCell, type DataTableColumnDef } from '@dynatrace/strato-components/tables';
import { formatLocalTime } from '../data/backups';
import { NewLookupDialog, type NewLookupDraft } from '../components/NewLookupDialog';
import { useLookupList, type LookupListItem } from '../data/useLookupList';
import { AccentButton } from '../components/AccentButton';

export interface EditorLocationState {
  newLookup?: NewLookupDraft;
}

/** Opens the lookup in the editor; a real link, so middle-click and "open in new tab" work too. */
function OpenLink({ path, label }: { path: string; label: string }) {
  return (
    <DataTableDefaultCell>
      <Link as={RouterLink} to={`/edit${path}`} title={label}>
        {label}
      </Link>
    </DataTableDefaultCell>
  );
}

const columns: DataTableColumnDef<LookupListItem>[] = [
  {
    id: 'path',
    header: 'Path',
    accessor: 'path',
    width: '3fr',
    minWidth: 240,
    cell: ({ rowData }) => <OpenLink path={rowData.path} label={rowData.path} />,
  },
  {
    id: 'displayName',
    header: 'Display name',
    accessor: (r) => r.displayName ?? '',
    width: '2fr',
    minWidth: 140,
    cell: ({ rowData }) => rowData.displayName ? <OpenLink path={rowData.path} label={rowData.displayName} /> : <DataTableDefaultCell />,
  },
  { id: 'description', header: 'Description', accessor: (r) => r.description ?? '', width: '2fr', minWidth: 140 },
  { id: 'lookupField', header: 'Key column', accessor: (r) => r.lookupField ?? '', width: '1fr', minWidth: 110 },
  { id: 'records', header: 'Records', accessor: (r) => r.records, columnType: 'number', width: 100 },
  { id: 'size', header: 'Size (bytes)', accessor: (r) => r.size, columnType: 'number', width: 120 },
  {
    id: 'modified',
    header: 'Modified (local time)',
    accessor: (r) => r.modified ?? '',
    width: 210,
    cell: ({ value }) => <DataTableDefaultCell>{value ? formatLocalTime(String(value)) : ''}</DataTableDefaultCell>,
  },
];

export const Overview = () => {
  const navigate = useNavigate();
  const { items, truncated, isLoading, error, refetch } = useLookupList();
  const [search, setSearch] = useState('');
  const [showNew, setShowNew] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) =>
      [i.path, i.displayName ?? '', i.description ?? ''].some((s) => s.toLowerCase().includes(q)),
    );
  }, [items, search]);

  const open = (path: string, state?: EditorLocationState) => navigate(`/edit${path}`, { state });

  return (
    <Flex flexDirection="column" padding={16} gap={16}>
      <TitleBar>
        <TitleBar.Title>Lookups</TitleBar.Title>
        <TitleBar.Subtitle>Lookup files under /lookups/ that you can edit</TitleBar.Subtitle>
        <TitleBar.Action style={{ flexShrink: 0 }}>
          <Flex gap={8}>
            <Button onClick={() => void refetch()}>Refresh</Button>
            <AccentButton onClick={() => setShowNew(true)}>
              New lookup
            </AccentButton>
          </Flex>
        </TitleBar.Action>
      </TitleBar>

      <SearchInput value={search} onChange={(v) => setSearch(v)} placeholder="Search by path, name or description" />

      {error && (
        <MessageContainer variant="critical">
          <MessageContainer.Title>Lookups could not be loaded</MessageContainer.Title>
          <MessageContainer.Description>{error.message}</MessageContainer.Description>
        </MessageContainer>
      )}
      {truncated && (
        <MessageContainer variant="warning">
          <MessageContainer.Description>The list may be incomplete: the query result was truncated.</MessageContainer.Description>
        </MessageContainer>
      )}

      <DataTable data={filtered} columns={columns} rowId={(r) => r.path} loading={isLoading} sortable resizable fullWidth variant={{ rowDensity: 'default', verticalAlignment: 'center' }}>
        <DataTable.EmptyState>
          {error ? (
            <EmptyState size="small" preset="no-result">
              <EmptyState.Title>No lookups to show</EmptyState.Title>
              <EmptyState.Details>The list could not be loaded, see the message above.</EmptyState.Details>
            </EmptyState>
          ) : search ? (
            <EmptyState size="small" preset="no-result">
              <EmptyState.Title>No lookups match your search</EmptyState.Title>
              <EmptyState.Details>Try a different path, name or description.</EmptyState.Details>
            </EmptyState>
          ) : (
            <EmptyState size="small" preset="create-new">
              <EmptyState.Title>No editable lookups yet</EmptyState.Title>
              <EmptyState.Details>Create a lookup to start editing it here.</EmptyState.Details>
              <EmptyState.Actions>
                <Button onClick={() => setShowNew(true)}>New lookup</Button>
              </EmptyState.Actions>
            </EmptyState>
          )}
        </DataTable.EmptyState>
        <DataTable.Pagination defaultPageSize={50} />
        <DataTable.RowActions>
          {(row: LookupListItem) => (
            <Button size="condensed" onClick={() => open(row.path)}>
              Open
            </Button>
          )}
        </DataTable.RowActions>
      </DataTable>

      {showNew && (
        <NewLookupDialog
          onDismiss={() => setShowNew(false)}
          onCreate={(draft) => {
            setShowNew(false);
            open(draft.path, { newLookup: draft });
          }}
        />
      )}
    </Flex>
  );
};
