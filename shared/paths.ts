const ROOT = '/lookups';
/** Name of the backup folder the app keeps next to the lookups in each folder. */
const BACKUP_FOLDER = '_lookup_editor_backups';
const MAX_PATH = 500;
const BACKUP_NAME = /^b\d{8}T\d{9}Z$/;

export function isValidLookupPath(p: string): boolean {
  if (typeof p !== 'string' || p.length > MAX_PATH) return false;
  if (!/^[a-zA-Z0-9\-_./]+$/.test(p)) return false;
  if (!p.startsWith(ROOT + '/')) return false;
  if (!/[a-zA-Z0-9]$/.test(p)) return false;
  const parts = p.split('/'); // first element is '' (leading slash)
  if (parts.length < 3) return false; // at least 2 slashes
  return parts.slice(1).every((s) => /[a-zA-Z0-9]/.test(s));
}

const DT_ROOT = '/lookups/dt';

/**
 * A lookup the app may edit: nothing inside a backup folder, not the Dynatrace-reserved /lookups/dt/
 * prefix, and no segment that backup folders use for their own files (`_meta`, backup stamps).
 */
export function isEditablePath(p: string): boolean {
  if (!isValidLookupPath(p) || !p.startsWith(ROOT + '/')) return false;
  if (p === DT_ROOT || p.startsWith(DT_ROOT + '/')) return false;
  return !p.split('/').some((s) => s === BACKUP_FOLDER || s === '_meta' || BACKUP_NAME.test(s));
}

/**
 * Backups of a lookup live next to it, in a backup folder in the lookup's own folder:
 * /lookups/team/ips -> /lookups/team/_lookup_editor_backups/ips. A policy on /lookups/team/ thus also
 * covers the backups, and access to backups never reaches further than access to the lookups.
 */
export function backupDir(path: string): string {
  const cut = path.lastIndexOf('/');
  return `${path.slice(0, cut)}/${BACKUP_FOLDER}/${path.slice(cut + 1)}`;
}

const pad = (n: number, w: number) => String(n).padStart(w, '0');

export function backupPath(path: string, at: Date): string {
  const stamp =
    `${pad(at.getUTCFullYear(), 4)}${pad(at.getUTCMonth() + 1, 2)}${pad(at.getUTCDate(), 2)}` +
    `T${pad(at.getUTCHours(), 2)}${pad(at.getUTCMinutes(), 2)}${pad(at.getUTCSeconds(), 2)}${pad(at.getUTCMilliseconds(), 3)}Z`;
  return `${backupDir(path)}/b${stamp}`;
}

export function metaPath(path: string): string {
  return `${backupDir(path)}/_meta`;
}

/** The lookup a backup or _meta file belongs to: <folder>/_lookup_editor_backups/<name>/<file> -> <folder>/<name>. */
export function originalPathFromBackup(p: string): string | null {
  const parts = p.split('/');
  if (parts.length < 5 || parts[parts.length - 3] !== BACKUP_FOLDER) return null;
  const last = parts[parts.length - 1];
  if (last !== '_meta' && !BACKUP_NAME.test(last)) return null;
  const original = [...parts.slice(0, -3), parts[parts.length - 2]].join('/');
  return original.startsWith(ROOT + '/') && isEditablePath(original) ? original : null;
}
